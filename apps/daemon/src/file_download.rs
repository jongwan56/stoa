//! Host file downloads. Consuming a one-use token opens a session that serves the same unchanged
//! file to every resumed range. Each HTTP request uses its own socket, outside the Pane relay.
use crate::{
    config::DaemonConfig,
    error::{DaemonError, DaemonResult},
};
use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use stoa_domain::PaneId;
use stoa_protocol::{ByteRange, FILE_DOWNLOAD_CHUNK_BYTES, FileDownloadHeader};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    sync::{Mutex, OwnedSemaphorePermit, Semaphore},
};
use tokio_tungstenite::tungstenite::{
    Message,
    client::IntoClientRequest,
    http::header,
    protocol::{CloseFrame, frame::coding::CloseCode},
};
use uuid::Uuid;

/// Long enough for a paused or interrupted download to resume the next day.
const SESSION_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);
const GRANT_LIFETIME: Duration = Duration::from_secs(60);
const MAX_SESSIONS: usize = 256;
const MAX_STREAMS: usize = 4;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// A client that stops reading holds the stream; closing it lets the client resume with a range.
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);

/// What a consumed download token grants.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grant {
    pub(crate) absolute_path: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
}

struct PendingGrant {
    pane: PaneId,
    issued: Instant,
    grant: Grant,
    preview: bool,
}

/// Stoa: reads a download's bytes again for each request, such as an image a user message sent
/// that the agent's native record holds, so nothing keeps a copy of them (patch 0037).
pub(crate) type FetchBytes =
    Arc<dyn Fn() -> BoxFuture<'static, DaemonResult<Vec<u8>>> + Send + Sync>;

/// Where a session's bytes come from: a file, or a source read again for each request and
/// checked against the bytes it gave when the session opened.
#[derive(Clone)]
enum Source {
    File {
        path: PathBuf,
        modified: Option<SystemTime>,
    },
    Fetched {
        fetch: FetchBytes,
        digest: [u8; 32],
    },
}

#[derive(Clone)]
struct Session {
    source: Source,
    file_name: String,
    mime_type: String,
    size: u64,
    created: Instant,
    preview_key: Option<crate::e2e::Key>,
}

impl Session {
    fn etag(&self) -> String {
        match &self.source {
            Source::File { modified, .. } => {
                let modified = modified
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |time| time.as_nanos());
                format!("\"{:x}-{modified:x}\"", self.size)
            }
            Source::Fetched { digest, .. } => {
                let hex: String = digest[..8]
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect();
                format!("\"{hex}\"")
            }
        }
    }

    fn matches(&self, metadata: &std::fs::Metadata) -> bool {
        let Source::File { modified, .. } = &self.source else {
            return false;
        };
        metadata.is_file() && metadata.len() == self.size && metadata.modified().ok() == *modified
    }
}

/// The bytes a range streams: an opened file, or bytes read again for this request.
enum BodyData {
    File(tokio::fs::File),
    Memory { bytes: Vec<u8>, position: usize },
}

/// An opened range ready to stream, holding one of the Host's stream slots.
struct Body {
    data: BodyData,
    remaining: u64,
    preview: Option<PreviewRecords>,
    _permit: OwnedSemaphorePermit,
}

const PREVIEW_RECORD: u64 = 64 * 1024;
const SEALED_RECORD: u64 = PREVIEW_RECORD + 32;

struct PreviewRecords {
    key: crate::e2e::Key,
    context: crate::e2e::RecordContext,
}

pub struct FileDownloads {
    grants: Mutex<HashMap<Uuid, PendingGrant>>,
    sessions: Mutex<HashMap<Uuid, Session>>,
    streams: Arc<Semaphore>,
}

impl Default for FileDownloads {
    fn default() -> Self {
        Self {
            grants: Mutex::default(),
            sessions: Mutex::default(),
            streams: Arc::new(Semaphore::new(MAX_STREAMS)),
        }
    }
}

impl FileDownloads {
    pub(crate) async fn issue(&self, pane: PaneId, grant: Grant, preview: bool) -> Uuid {
        let mut grants = self.grants.lock().await;
        grants.retain(|_, entry| entry.issued.elapsed() < GRANT_LIFETIME);
        let token = Uuid::new_v4();
        grants.insert(
            token,
            PendingGrant {
                pane,
                issued: Instant::now(),
                grant,
                preview,
            },
        );
        token
    }

    pub(crate) async fn consume(&self, pane: PaneId, token: &Value) -> DaemonResult<Value> {
        let expired = || DaemonError::said(stoa_protocol::agent_text!("daemon.download.expired"));
        let token = token
            .as_str()
            .and_then(|token| token.parse::<Uuid>().ok())
            .ok_or_else(expired)?;
        let grant = {
            let mut grants = self.grants.lock().await;
            if grants.get(&token).is_none_or(|entry| entry.pane != pane) {
                return Err(expired());
            }
            grants
                .remove(&token)
                .expect("the token exists while the grants lock is held")
        };
        if grant.issued.elapsed() >= GRANT_LIFETIME {
            return Err(expired());
        }
        self.register(grant.grant, grant.preview).await
    }

    /// Opens a session for the file a consumed token granted; the client downloads it by ID.
    pub(crate) async fn register(&self, grant: Grant, preview: bool) -> DaemonResult<Value> {
        let path = PathBuf::from(grant.absolute_path);
        let metadata = tokio::fs::metadata(&path).await?;
        if !metadata.is_file() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.download.filesOnly"
            )));
        }
        let session = Session {
            source: Source::File {
                path,
                modified: metadata.modified().ok(),
            },
            file_name: grant.file_name,
            mime_type: grant.mime_type,
            size: metadata.len(),
            created: Instant::now(),
            preview_key: preview.then(rand::random),
        };
        Ok(self.insert(session).await)
    }

    /// Stoa: opens a session whose bytes `fetch` reads again for each request; `bytes` is what
    /// it gave now, which every later read must match (patch 0037).
    pub(crate) async fn register_fetched(
        &self,
        file_name: String,
        mime_type: String,
        bytes: &[u8],
        fetch: FetchBytes,
        preview: bool,
    ) -> Value {
        let session = Session {
            source: Source::Fetched {
                fetch,
                digest: Sha256::digest(bytes).into(),
            },
            file_name,
            mime_type,
            size: bytes.len() as u64,
            created: Instant::now(),
            preview_key: preview.then(rand::random),
        };
        self.insert(session).await
    }

    async fn insert(&self, session: Session) -> Value {
        let id = Uuid::new_v4();
        let mut response =
            json!({"sessionId": id, "fileName": session.file_name, "size": session.size});
        if let Some(key) = session.preview_key {
            use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
            response["previewKey"] = json!(URL_SAFE_NO_PAD.encode(key));
            response["mimeType"] = json!(session.mime_type);
        }
        let mut sessions = self.sessions.lock().await;
        sessions.retain(|_, session| session.created.elapsed() < SESSION_LIFETIME);
        if sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, session)| session.created)
                .map(|(id, _)| *id)
        {
            sessions.remove(&oldest);
        }
        sessions.insert(id, session);
        response
    }

    /// Streams one HTTP request's range of a session to the Server.
    pub async fn serve(
        self: Arc<Self>,
        config: DaemonConfig,
        credential: String,
        runtime_id: Uuid,
        request_id: Uuid,
        session_id: Uuid,
        range: Option<ByteRange>,
    ) {
        let (header, body) = self.prepare(session_id, range).await;
        if let Err(error) = stream(&config, &credential, runtime_id, request_id, header, body).await
        {
            tracing::debug!(%error, %request_id, "file download stream ended early");
        }
    }

    async fn prepare(
        &self,
        session_id: Uuid,
        range: Option<ByteRange>,
    ) -> (FileDownloadHeader, Option<Body>) {
        let session = {
            let mut sessions = self.sessions.lock().await;
            match sessions.get(&session_id) {
                Some(session) if session.created.elapsed() < SESSION_LIFETIME => session.clone(),
                Some(_) => {
                    sessions.remove(&session_id);
                    return (FileDownloadHeader::NotFound, None);
                }
                None => return (FileDownloadHeader::NotFound, None),
            }
        };
        let Ok(permit) = self.streams.clone().try_acquire_owned() else {
            return (FileDownloadHeader::Busy, None);
        };
        let wire_size = if session.preview_key.is_some() {
            session
                .size
                .saturating_add(session.size.div_ceil(PREVIEW_RECORD).saturating_mul(32))
        } else {
            session.size
        };
        let unsatisfiable = || {
            (
                FileDownloadHeader::RangeNotSatisfiable { size: wire_size },
                None,
            )
        };
        let (start, end, partial) = match range {
            Some(range) => match range.resolve(wire_size) {
                Some((start, end)) => (start, end, true),
                None => return unsatisfiable(),
            },
            None => (0, wire_size.saturating_sub(1), false),
        };
        let preview = if let Some(key) = session.preview_key {
            if start % SEALED_RECORD != 0
                || (end + 1 != wire_size && (end + 1) % SEALED_RECORD != 0 && wire_size != 0)
            {
                return unsatisfiable();
            }
            Some(PreviewRecords {
                key,
                context: crate::e2e::RecordContext {
                    session_id,
                    index: start / SEALED_RECORD,
                    plain_size: session.size,
                },
            })
        } else {
            None
        };
        let plain_start = if preview.is_some() {
            start / SEALED_RECORD * PREVIEW_RECORD
        } else {
            start
        };
        let remaining = if wire_size == 0 {
            0
        } else if preview.is_some() {
            ((end / SEALED_RECORD + 1) * PREVIEW_RECORD).min(session.size) - plain_start
        } else {
            end - start + 1
        };
        let data = match &session.source {
            Source::File { path, .. } => {
                let Ok(mut file) = open(path).await else {
                    return (FileDownloadHeader::Changed, None);
                };
                // Compare the opened file, not the path, so a replacement cannot slip in between.
                if !file
                    .metadata()
                    .await
                    .is_ok_and(|metadata| session.matches(&metadata))
                {
                    self.sessions.lock().await.remove(&session_id);
                    return (FileDownloadHeader::Changed, None);
                }
                if plain_start > 0
                    && file
                        .seek(std::io::SeekFrom::Start(plain_start))
                        .await
                        .is_err()
                {
                    return (FileDownloadHeader::Changed, None);
                }
                BodyData::File(file)
            }
            Source::Fetched { fetch, digest } => {
                let fetched = fetch().await;
                let Ok(bytes) = fetched.as_ref().map(|bytes| bytes.as_slice()) else {
                    return (FileDownloadHeader::Changed, None);
                };
                if bytes.len() as u64 != session.size || Sha256::digest(bytes)[..] != digest[..] {
                    self.sessions.lock().await.remove(&session_id);
                    return (FileDownloadHeader::Changed, None);
                }
                BodyData::Memory {
                    bytes: fetched.unwrap_or_default(),
                    position: plain_start as usize,
                }
            }
        };
        let header = if preview.is_some() {
            FileDownloadHeader::ReadySealed {
                size: wire_size,
                start,
                end,
                partial,
            }
        } else {
            FileDownloadHeader::Ready {
                file_name: session.file_name.clone(),
                mime_type: session.mime_type.clone(),
                size: session.size,
                start,
                end: if session.size == 0 { 0 } else { end },
                partial,
                etag: session.etag(),
            }
        };
        (
            header,
            Some(Body {
                data,
                remaining,
                preview,
                _permit: permit,
            }),
        )
    }
}

pub(crate) async fn open(path: &std::path::Path) -> std::io::Result<tokio::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    // A path replaced by a FIFO must not block the open and hold a stream slot forever; reads of
    // a regular file ignore O_NONBLOCK, and anything else fails the metadata check.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        // Validation checks the handle's file type, including a replaced final symlink.
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let path = path.to_owned();
    let file = stoa_text::spawn_blocking(move || options.open(path))
        .await
        .map_err(std::io::Error::other)??;
    Ok(tokio::fs::File::from_std(file))
}

/// The next chunk of a body; a file that ends early has changed and must not look complete.
async fn next_chunk(body: &mut Body) -> DaemonResult<Option<Vec<u8>>> {
    if body.remaining == 0 {
        return Ok(None);
    }
    let limit = if body.preview.is_some() {
        PREVIEW_RECORD
    } else {
        FILE_DOWNLOAD_CHUNK_BYTES as u64
    };
    let length = body.remaining.min(limit) as usize;
    let chunk = match &mut body.data {
        BodyData::File(file) => {
            let mut chunk = vec![0; length];
            file.read_exact(&mut chunk).await.map_err(|error| {
                if error.kind() == std::io::ErrorKind::UnexpectedEof {
                    DaemonError::remote("the file became shorter while it was being downloaded")
                } else {
                    error.into()
                }
            })?;
            chunk
        }
        BodyData::Memory { bytes, position } => {
            let chunk = bytes
                .get(*position..*position + length)
                .ok_or_else(|| {
                    DaemonError::remote("the image changed while it was being downloaded")
                })?
                .to_vec();
            *position += length;
            chunk
        }
    };
    body.remaining -= length as u64;
    if let Some(preview) = &mut body.preview {
        let sealed = preview
            .context
            .seal(&preview.key, &chunk)
            .map_err(|error| DaemonError::configuration(error.to_string()))?;
        preview.context.index += 1;
        return Ok(Some(sealed));
    }
    Ok(Some(chunk))
}

async fn stream(
    config: &DaemonConfig,
    credential: &str,
    runtime_id: Uuid,
    request_id: Uuid,
    header: FileDownloadHeader,
    mut body: Option<Body>,
) -> DaemonResult<()> {
    let url = crate::runtime::download_url(config, runtime_id, request_id)?;
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}")
            .parse()
            .map_err(|_| DaemonError::configuration("invalid credential header"))?,
    );
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(FILE_DOWNLOAD_CHUNK_BYTES))
        .max_frame_size(Some(FILE_DOWNLOAD_CHUNK_BYTES));
    let (socket, _) = tokio::time::timeout(
        CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async_with_config(request, Some(config), false),
    )
    .await
    .map_err(|_| DaemonError::configuration("download connect timed out"))??;
    let (mut sink, mut incoming) = socket.split();
    // The Server only closes this socket; reading keeps its pings answered while the file streams.
    let reader = tokio::spawn(async move { while let Some(Ok(_)) = incoming.next().await {} });
    let reader = stoa_transport::AbortTask(reader);
    send(
        &mut sink,
        Message::Text(serde_json::to_string(&header)?.into()),
    )
    .await?;
    if let Some(body) = body.as_mut() {
        loop {
            match next_chunk(body).await {
                Ok(Some(chunk)) => send(&mut sink, Message::Binary(chunk.into())).await?,
                Ok(None) => break,
                Err(error) => {
                    let close = CloseFrame {
                        code: CloseCode::Error,
                        reason: "file changed".into(),
                    };
                    let _ = send(&mut sink, Message::Close(Some(close))).await;
                    return Err(error);
                }
            }
        }
    }
    let close = CloseFrame {
        code: CloseCode::Normal,
        reason: "".into(),
    };
    send(&mut sink, Message::Close(Some(close))).await?;
    drop(reader);
    Ok(())
}

async fn send<S>(sink: &mut S, message: Message) -> DaemonResult<()>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    tokio::time::timeout(WRITE_TIMEOUT, sink.send(message))
        .await
        .map_err(|_| DaemonError::configuration("download write timed out"))??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("stoa-download-test-{}", Uuid::now_v7()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn session(downloads: &FileDownloads, path: &std::path::Path) -> Uuid {
        let response = downloads
            .register(
                Grant {
                    absolute_path: path.to_string_lossy().into_owned(),
                    file_name: "clip.bin".into(),
                    mime_type: "application/octet-stream".into(),
                },
                false,
            )
            .await
            .unwrap();
        response["sessionId"].as_str().unwrap().parse().unwrap()
    }

    async fn read_all(body: &mut Body) -> Vec<u8> {
        let mut bytes = Vec::new();
        while let Some(chunk) = next_chunk(body).await.unwrap() {
            assert!(chunk.len() <= FILE_DOWNLOAD_CHUNK_BYTES);
            bytes.extend(chunk);
        }
        bytes
    }

    #[tokio::test]
    async fn sessions_serve_whole_files_and_resumed_ranges_of_the_same_bytes() {
        let directory = TempDir::new();
        let path = directory.path().join("clip.bin");
        let content: Vec<u8> = (0..(FILE_DOWNLOAD_CHUNK_BYTES * 2 + 17))
            .map(|index| (index % 251) as u8)
            .collect();
        std::fs::write(&path, &content).unwrap();
        let downloads = FileDownloads::default();
        let id = session(&downloads, &path).await;

        let (header, body) = downloads.prepare(id, None).await;
        let FileDownloadHeader::Ready {
            size,
            start,
            end,
            partial,
            ref etag,
            ..
        } = header
        else {
            panic!("expected a ready header, got {header:?}");
        };
        assert_eq!(
            (size, start, end, partial),
            (content.len() as u64, 0, content.len() as u64 - 1, false)
        );
        assert_eq!(read_all(&mut body.unwrap()).await, content);

        let resume = ByteRange::parse("bytes=300000-").unwrap();
        let (header, body) = downloads.prepare(id, Some(resume)).await;
        assert!(
            matches!(header, FileDownloadHeader::Ready { start: 300000, partial: true, etag: ref again, .. } if again == etag)
        );
        assert_eq!(read_all(&mut body.unwrap()).await, content[300000..]);

        let beyond = ByteRange::parse("bytes=999999999-").unwrap();
        assert!(matches!(
            downloads.prepare(id, Some(beyond)).await.0,
            FileDownloadHeader::RangeNotSatisfiable { .. }
        ));
        assert_eq!(
            downloads.prepare(Uuid::new_v4(), None).await.0,
            FileDownloadHeader::NotFound
        );
    }

    #[tokio::test]
    async fn a_changed_file_ends_its_session_instead_of_mixing_versions() {
        let directory = TempDir::new();
        let path = directory.path().join("clip.bin");
        std::fs::write(&path, b"first version").unwrap();
        let downloads = FileDownloads::default();
        let id = session(&downloads, &path).await;
        std::fs::write(&path, b"second, longer version").unwrap();
        assert_eq!(
            downloads.prepare(id, None).await.0,
            FileDownloadHeader::Changed
        );
        assert_eq!(
            downloads.prepare(id, None).await.0,
            FileDownloadHeader::NotFound
        );
    }

    #[tokio::test]
    async fn empty_files_and_stream_limits() {
        let directory = TempDir::new();
        let path = directory.path().join("empty");
        std::fs::write(&path, b"").unwrap();
        let downloads = FileDownloads::default();
        let id = session(&downloads, &path).await;
        let (header, body) = downloads.prepare(id, None).await;
        assert!(matches!(header, FileDownloadHeader::Ready { size: 0, .. }));
        assert!(read_all(&mut body.unwrap()).await.is_empty());

        let held: Vec<_> =
            futures_util::future::join_all((0..MAX_STREAMS).map(|_| downloads.prepare(id, None)))
                .await;
        assert!(held.iter().all(|(_, body)| body.is_some()));
        assert_eq!(
            downloads.prepare(id, None).await.0,
            FileDownloadHeader::Busy
        );
        drop(held);
        assert!(downloads.prepare(id, None).await.1.is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_replaced_by_a_fifo_does_not_hold_a_stream() {
        let directory = TempDir::new();
        let path = directory.path().join("clip.bin");
        std::fs::write(&path, b"x").unwrap();
        let downloads = FileDownloads::default();
        let id = session(&downloads, &path).await;
        std::fs::remove_file(&path).unwrap();
        let fifo = std::ffi::CString::new(path.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let prepared =
            tokio::time::timeout(Duration::from_secs(5), downloads.prepare(id, None)).await;
        assert_eq!(prepared.unwrap().0, FileDownloadHeader::Changed);
        assert_eq!(downloads.streams.available_permits(), MAX_STREAMS);
    }

    #[tokio::test]
    async fn only_files_open_sessions() {
        let directory = TempDir::new();
        let error = stoa_text::scope(
            stoa_text::Language::Ko,
            FileDownloads::default().register(
                Grant {
                    absolute_path: directory.path().to_string_lossy().into_owned(),
                    file_name: "folder".into(),
                    mime_type: "application/octet-stream".into(),
                },
                false,
            ),
        )
        .await
        .unwrap_err();
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || error.to_string()),
            "파일만 다운로드할 수 있습니다."
        );
    }
    // Stoa: an image a user message sent is read from the agent's record for each request and
    // never kept (patch 0037).
    #[tokio::test]
    async fn fetched_sessions_read_their_bytes_again_and_refuse_changed_bytes() {
        let content: Vec<u8> = (0..(FILE_DOWNLOAD_CHUNK_BYTES + 9))
            .map(|index| (index % 253) as u8)
            .collect();
        let current = Arc::new(std::sync::Mutex::new(Some(content.clone())));
        let source = Arc::clone(&current);
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = Arc::clone(&reads);
        let fetch: FetchBytes = Arc::new(move || {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let bytes = source.lock().unwrap().clone();
            Box::pin(async move { bytes.ok_or_else(|| DaemonError::remote("the record is gone")) })
        });
        let downloads = FileDownloads::default();
        let response = downloads
            .register_fetched(
                "image-1.png".into(),
                "image/png".into(),
                &content,
                fetch,
                false,
            )
            .await;
        assert_eq!(response["fileName"], json!("image-1.png"));
        assert_eq!(response["size"], json!(content.len()));
        let id: Uuid = response["sessionId"].as_str().unwrap().parse().unwrap();

        let (header, body) = downloads.prepare(id, None).await;
        let FileDownloadHeader::Ready {
            ref mime_type,
            size,
            ref etag,
            ..
        } = header
        else {
            panic!("expected a ready header, got {header:?}");
        };
        assert_eq!(
            (mime_type.as_str(), size),
            ("image/png", content.len() as u64)
        );
        let etag = etag.clone();
        assert_eq!(read_all(&mut body.unwrap()).await, content);

        let resume = ByteRange::parse("bytes=100-").unwrap();
        let (header, body) = downloads.prepare(id, Some(resume)).await;
        let FileDownloadHeader::Ready {
            start,
            partial,
            etag: ref resumed,
            ..
        } = header
        else {
            panic!("expected a ready range, got {header:?}");
        };
        assert_eq!((start, partial, resumed), (100, true, &etag));
        assert_eq!(read_all(&mut body.unwrap()).await, content[100..]);
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 2);

        // A record that no longer holds the same bytes ends the session.
        *current.lock().unwrap() = Some(b"other bytes".to_vec());
        assert!(matches!(
            downloads.prepare(id, None).await.0,
            FileDownloadHeader::Changed
        ));
        assert!(matches!(
            downloads.prepare(id, None).await.0,
            FileDownloadHeader::NotFound
        ));
    }
}
