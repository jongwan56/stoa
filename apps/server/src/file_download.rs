//! Host file downloads over plain HTTP, so browsers and native download managers stream large
//! files to disk and resume them with ranges. Each request asks the Daemon for one byte stream,
//! which arrives on its own socket and is read only as fast as the client reads the response.
use crate::{
    AppError, AppResult, AppState, auth::authenticate_daemon, hub::DaemonCredential,
    websocket::DaemonRuntimeQuery,
};
use axum::{
    body::{Body, Bytes},
    extract::{
        Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::{collections::HashMap, time::Duration};
use stoa_domain::DaemonId;
use stoa_protocol::{
    ByteRange, DaemonServerMessage, FILE_DOWNLOAD_CHUNK_BYTES, FileDownloadHeader,
};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_PENDING: usize = 64;
/// How long the Daemon has to open its socket and describe the file.
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
/// A stream that stops while the client is still reading has failed; the client resumes later.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

type PendingKey = (DaemonId, Uuid);

/// The Daemon's socket for one request, closed when its credential stops being valid.
struct DaemonStream {
    socket: WebSocket,
    credential: DaemonCredential,
}

#[derive(Default)]
pub struct FileDownloads {
    pending: std::sync::Mutex<HashMap<PendingKey, oneshot::Sender<DaemonStream>>>,
}

impl FileDownloads {
    fn pending(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<PendingKey, oneshot::Sender<DaemonStream>>> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Removes an unanswered request when the HTTP caller gives up.
struct PendingGuard<'a> {
    downloads: &'a FileDownloads,
    key: PendingKey,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.downloads.pending().remove(&self.key);
    }
}

/// `GET /api/daemons/{daemon_id}/downloads/{session_id}`: the session's bytes as an attachment.
pub async fn download(
    State(state): State<AppState>,
    Path((daemon_id, session_id)): Path<(DaemonId, Uuid)>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let ranged = headers.contains_key(header::RANGE);
    let started = std::time::Instant::now();
    let result = download_inner(&state, daemon_id, session_id, headers).await;
    let status = result
        .as_ref()
        .map_or(500, |response| response.status().as_u16());
    stoa_telemetry::event("download.request")
        .duration(started.elapsed())
        .value("status", f64::from(status))
        .value("ranged", if ranged { 1.0 } else { 0.0 })
        .attr("daemonId", daemon_id.to_string())
        .attr("downloadSession", session_id.to_string())
        .emit();
    result
}

async fn download_inner(
    state: &AppState,
    daemon_id: DaemonId,
    session_id: Uuid,
    headers: HeaderMap,
) -> AppResult<Response> {
    // A download is a navigation, which carries the session cookie but no Origin header.
    crate::access::require_access(state, &headers)
        .await?
        .require_daemon(daemon_id)?;
    stream(state, daemon_id, session_id, headers).await
}

/// Streams a download session's bytes from its Host to a requester already allowed to have them.
pub(crate) async fn stream(
    state: &AppState,
    daemon_id: DaemonId,
    session_id: Uuid,
    headers: HeaderMap,
) -> AppResult<Response> {
    if !state.hub.online_daemons().await.contains(&daemon_id) {
        return Ok(failure(
            StatusCode::CONFLICT,
            stoa_text::text!("server.downloads.hostOffline"),
        ));
    }
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(ByteRange::parse);
    let request_id = Uuid::now_v7();
    let key = (daemon_id, request_id);
    let (sender, receiver) = oneshot::channel();
    {
        let mut pending = state.file_downloads.pending();
        if pending.len() >= MAX_PENDING {
            return Ok(busy());
        }
        pending.insert(key, sender);
    }
    let stream = {
        let _guard = PendingGuard {
            downloads: &state.file_downloads,
            key,
        };
        if !state
            .hub
            .send_daemon_control(
                daemon_id,
                DaemonServerMessage::OpenFileDownload {
                    request_id,
                    session_id,
                    range,
                },
            )
            .await
        {
            return Ok(failure(
                StatusCode::SERVICE_UNAVAILABLE,
                stoa_text::text!("server.downloads.hostDisconnected"),
            ));
        }
        match tokio::time::timeout(OPEN_TIMEOUT, receiver).await {
            Ok(Ok(stream)) => stream,
            _ => {
                return Ok(failure(
                    StatusCode::GATEWAY_TIMEOUT,
                    stoa_text::text!("server.downloads.noFile"),
                ));
            }
        }
    };
    respond(
        stream,
        TransferDiagnostics {
            daemon_id,
            session_id,
            started: std::time::Instant::now(),
            received: 0,
            expected: 0,
            result: "header_failed",
        },
    )
    .await
}

async fn respond(
    mut stream: DaemonStream,
    mut diagnostics: TransferDiagnostics,
) -> AppResult<Response> {
    let header = tokio::select! {
        header = tokio::time::timeout(OPEN_TIMEOUT, stream.socket.recv()) => header.ok(),
        () = stream.credential.revoked() => None,
    };
    let header = match header {
        Some(Some(Ok(Message::Text(text)))) => serde_json::from_str::<FileDownloadHeader>(&text)
            .map_err(|_| AppError::internal("download header"))?,
        _ => {
            return Ok(failure(
                StatusCode::BAD_GATEWAY,
                stoa_text::text!("server.downloads.noFile"),
            ));
        }
    };
    let (file_name, mime_type, size, start, end, partial, etag) = match header {
        FileDownloadHeader::Ready {
            file_name,
            mime_type,
            size,
            start,
            end,
            partial,
            etag,
        } => (Some(file_name), mime_type, size, start, end, partial, etag),
        FileDownloadHeader::ReadySealed {
            size,
            start,
            end,
            partial,
        } => (
            None,
            "application/octet-stream".to_owned(),
            size,
            start,
            end,
            partial,
            format!("\"{}\"", diagnostics.session_id),
        ),
        header => {
            return Ok(match header {
                FileDownloadHeader::RangeNotSatisfiable { size } => {
                    let mut response = failure(
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        stoa_text::text!("server.downloads.rangeOutside"),
                    );
                    if let Ok(value) = HeaderValue::from_str(&format!("bytes */{size}")) {
                        response.headers_mut().insert(header::CONTENT_RANGE, value);
                    }
                    response
                }
                FileDownloadHeader::Changed => failure(
                    StatusCode::GONE,
                    stoa_text::text!("server.downloads.changed"),
                ),
                FileDownloadHeader::Busy => busy(),
                _ => failure(
                    StatusCode::NOT_FOUND,
                    stoa_text::text!("server.downloads.expired"),
                ),
            });
        }
    };
    // An empty file has no bytes; any other range must lie inside the file.
    let valid = if size == 0 {
        start == 0 && end == 0 && !partial
    } else {
        start <= end && end < size
    };
    if !valid {
        return Ok(failure(
            StatusCode::BAD_GATEWAY,
            stoa_text::text!("server.downloads.badRange"),
        ));
    }
    let length = if size == 0 { 0 } else { end - start + 1 };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime_type)
            .unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, value);
    }
    if let Some(file_name) = file_name
        && let Ok(value) = HeaderValue::from_str(&content_disposition(&file_name))
    {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    if partial && let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")) {
        headers.insert(header::CONTENT_RANGE, value);
    }
    let status = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    diagnostics.expected = length;
    diagnostics.result = "client_disconnected";
    Ok((
        status,
        headers,
        Body::from_stream(body(stream, length, diagnostics)),
    )
        .into_response())
}

/// The response body: exactly `length` bytes, or an error that aborts the response so a client
/// never mistakes a cut-off stream for the whole file.
fn body(
    stream: DaemonStream,
    length: u64,
    diagnostics: TransferDiagnostics,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> {
    futures_util::stream::unfold(Some((stream, 0u64, diagnostics)), move |state| async move {
        let (mut stream, received, mut diagnostics) = state?;
        if received == length {
            diagnostics.result = "complete";
            let _ = stream.socket.send(Message::Close(None)).await;
            return None;
        }
        loop {
            let message = tokio::select! {
                message = tokio::time::timeout(IDLE_TIMEOUT, stream.socket.recv()) => match message {
                    Ok(message) => message,
                    Err(_) => { diagnostics.result = "host_timeout"; return Some((Err(interrupted("Host stopped sending")), None)); },
                },
                () = stream.credential.revoked() => {
                    diagnostics.result = "credential_revoked";
                    return Some((Err(interrupted("Host credential was revoked")), None));
                }
            };
            match message {
                Some(Ok(Message::Binary(bytes))) => {
                    let received = received + bytes.len() as u64;
                    diagnostics.received = received;
                    if received > length {
                        diagnostics.result = "invalid_length";
                        return Some((Err(interrupted("Host sent too many bytes")), None));
                    }
                    if received == length {
                        diagnostics.result = "complete";
                    }
                    return Some((Ok(bytes), Some((stream, received, diagnostics))));
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => {
                    diagnostics.result = "host_interrupted";
                    return Some((Err(interrupted("Host stream ended early")), None));
                }
            }
        }
    })
}

fn interrupted(message: &'static str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::UnexpectedEof, message)
}

/// `attachment` with an ASCII fallback and the exact UTF-8 name (RFC 6266).
fn content_disposition(file_name: &str) -> String {
    let fallback: String = file_name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for byte in file_name.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}

fn failure(status: StatusCode, message: String) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        message,
    )
        .into_response()
}

fn busy() -> Response {
    let mut response = failure(
        StatusCode::SERVICE_UNAVAILABLE,
        stoa_text::text!("server.downloads.busy"),
    );
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
    response
}

/// `/ws/daemon/{daemon_id}/downloads/{request_id}`: the Daemon's answer to one request.
pub async fn daemon_upgrade(
    State(state): State<AppState>,
    Path((daemon_id, request_id)): Path<(DaemonId, Uuid)>,
    Query(runtime): Query<DaemonRuntimeQuery>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let credential = authenticate_daemon(&state, daemon_id, &headers).await?;
    if !state
        .hub
        .is_current_runtime(daemon_id, runtime.runtime_id)
        .await
    {
        return Err(AppError::Forbidden);
    }
    let sender = state
        .file_downloads
        .pending()
        .remove(&(daemon_id, request_id))
        .ok_or(AppError::NotFound)?;
    Ok(upgrade
        .max_message_size(FILE_DOWNLOAD_CHUNK_BYTES + 4096)
        .max_frame_size(FILE_DOWNLOAD_CHUNK_BYTES + 4096)
        .on_upgrade(move |socket| async move {
            let _ = sender.send(DaemonStream { socket, credential });
        }))
}

struct TransferDiagnostics {
    daemon_id: DaemonId,
    session_id: Uuid,
    started: std::time::Instant,
    received: u64,
    expected: u64,
    result: &'static str,
}

impl Drop for TransferDiagnostics {
    fn drop(&mut self) {
        stoa_telemetry::event("download.transfer")
            .duration(self.started.elapsed())
            .value("bytes", self.received as f64)
            .value("expected", self.expected as f64)
            .attr("daemonId", self.daemon_id.to_string())
            .attr("downloadSession", self.session_id.to_string())
            .attr("result", self.result)
            .emit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::harness;
    use futures_util::SinkExt;
    use stoa_protocol::DaemonConnectionStatus;
    use tokio_tungstenite::tungstenite::{Message as DaemonFrame, client::IntoClientRequest};

    struct Fixture {
        state: AppState,
        daemon: DaemonId,
        runtime: Uuid,
        commands: tokio::sync::mpsc::Receiver<DaemonServerMessage>,
        base: String,
        _server: stoa_transport::AbortTask<()>,
    }

    async fn fixture() -> Fixture {
        let pool = harness::database().await;
        harness::add_session(&pool, "device").await;
        let daemon = harness::add_host_with_credential(&pool, "daemon-credential").await;
        let state = AppState::new(pool, harness::config_at(harness::ORIGIN));
        let runtime = Uuid::now_v7();
        let (_, commands, _) = state
            .hub
            .register_daemon_control(daemon, runtime, None, DaemonConnectionStatus::Online)
            .await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("127.0.0.1:{}", listener.local_addr().unwrap().port());
        let app = crate::router(state.clone());
        let server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        }));
        Fixture {
            state,
            daemon,
            runtime,
            commands,
            base,
            _server: server,
        }
    }

    /// Acts as the Daemon for one request: answers with `header`, then `chunks`, then closes
    /// normally unless `cut` asks it to drop the socket early.
    async fn answer(
        fixture: &mut Fixture,
        header: FileDownloadHeader,
        chunks: Vec<Vec<u8>>,
        cut: bool,
    ) -> (Uuid, Option<ByteRange>) {
        let Some(DaemonServerMessage::OpenFileDownload {
            request_id,
            session_id,
            range,
        }) = fixture.commands.recv().await
        else {
            panic!("expected a download request");
        };
        let url = format!(
            "ws://{}/ws/daemon/{}/downloads/{request_id}?runtimeId={}",
            fixture.base, fixture.daemon, fixture.runtime
        );
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("authorization", "Bearer daemon-credential".parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket
            .send(DaemonFrame::Text(
                serde_json::to_string(&header).unwrap().into(),
            ))
            .await
            .unwrap();
        tokio::spawn(async move {
            for chunk in chunks {
                if socket
                    .send(DaemonFrame::Binary(chunk.into()))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            if !cut {
                let _ = socket.close(None).await;
            }
        });
        (session_id, range)
    }

    fn get(fixture: &Fixture, session: Uuid) -> reqwest::RequestBuilder {
        reqwest::Client::new()
            .get(format!(
                "http://{}/api/daemons/{}/downloads/{session}",
                fixture.base, fixture.daemon
            ))
            .header("cookie", "__Host-stoa_session=device")
    }

    fn ready(size: u64, start: u64, end: u64, partial: bool) -> FileDownloadHeader {
        FileDownloadHeader::Ready {
            file_name: "회의 녹화.mp4".into(),
            mime_type: "video/mp4".into(),
            size,
            start,
            end,
            partial,
            etag: "\"a-1\"".into(),
        }
    }

    #[tokio::test]
    async fn downloads_stream_whole_files_and_ranges_from_the_daemon_socket() {
        let mut fixture = fixture().await;
        let session = Uuid::new_v4();
        let unauthenticated = reqwest::get(format!(
            "http://{}/api/daemons/{}/downloads/{session}",
            fixture.base, fixture.daemon
        ))
        .await
        .unwrap();
        assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);

        let content: Vec<u8> = (0..700_000u32).map(|index| (index % 253) as u8).collect();
        let request = tokio::spawn(get(&fixture, session).send());
        let chunks = content
            .chunks(FILE_DOWNLOAD_CHUNK_BYTES)
            .map(<[u8]>::to_vec)
            .collect();
        let (requested, range) = answer(
            &mut fixture,
            ready(700_000, 0, 699_999, false),
            chunks,
            false,
        )
        .await;
        assert_eq!((requested, range), (session, None));
        let response = request.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers().clone();
        assert_eq!(headers[header::CONTENT_LENGTH], "700000");
        assert_eq!(headers[header::ACCEPT_RANGES], "bytes");
        assert_eq!(headers[header::ETAG], "\"a-1\"");
        assert_eq!(headers[header::CONTENT_TYPE], "video/mp4");
        assert!(
            headers[header::CONTENT_DISPOSITION]
                .to_str()
                .unwrap()
                .ends_with("filename*=UTF-8''%ED%9A%8C%EC%9D%98%20%EB%85%B9%ED%99%94.mp4")
        );
        assert_eq!(response.bytes().await.unwrap(), content);

        let request = tokio::spawn(
            get(&fixture, session)
                .header("range", "bytes=600000-")
                .send(),
        );
        let (_, range) = answer(
            &mut fixture,
            ready(700_000, 600_000, 699_999, true),
            vec![content[600_000..].to_vec()],
            false,
        )
        .await;
        assert_eq!(range, ByteRange::parse("bytes=600000-"));
        let response = request.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[header::CONTENT_RANGE],
            "bytes 600000-699999/700000"
        );
        assert_eq!(response.bytes().await.unwrap(), content[600_000..]);
        assert!(fixture.state.file_downloads.pending().is_empty());
    }

    #[tokio::test]
    async fn a_client_that_stops_reading_stalls_the_daemon_instead_of_filling_server_memory() {
        let mut fixture = fixture().await;
        let chunks = 256u64;
        let size = chunks * FILE_DOWNLOAD_CHUNK_BYTES as u64;
        let request = tokio::spawn(get(&fixture, Uuid::new_v4()).send());
        let Some(DaemonServerMessage::OpenFileDownload { request_id, .. }) =
            fixture.commands.recv().await
        else {
            panic!("expected a download request");
        };
        let url = format!(
            "ws://{}/ws/daemon/{}/downloads/{request_id}?runtimeId={}",
            fixture.base, fixture.daemon, fixture.runtime
        );
        let mut daemon_request = url.into_client_request().unwrap();
        daemon_request
            .headers_mut()
            .insert("authorization", "Bearer daemon-credential".parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(daemon_request)
            .await
            .unwrap();
        let header = ready(size, 0, size - 1, false);
        socket
            .send(DaemonFrame::Text(
                serde_json::to_string(&header).unwrap().into(),
            ))
            .await
            .unwrap();
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let counter = sent.clone();
        let sender = tokio::spawn(async move {
            let chunk = Bytes::from(vec![7u8; FILE_DOWNLOAD_CHUNK_BYTES]);
            for _ in 0..chunks {
                socket
                    .send(DaemonFrame::Binary(chunk.clone()))
                    .await
                    .unwrap();
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            socket.close(None).await.unwrap();
        });
        let mut response = request.await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let stalled = sent.load(std::sync::atomic::Ordering::Relaxed);
        assert!(
            stalled < chunks / 2,
            "the Server buffered {stalled} of {chunks} chunks"
        );
        let mut received = 0u64;
        while let Some(chunk) = response.chunk().await.unwrap() {
            received += chunk.len() as u64;
        }
        assert_eq!(received, size);
        sender.await.unwrap();
    }

    #[tokio::test]
    async fn a_cut_stream_fails_the_response_instead_of_completing_a_short_file() {
        let mut fixture = fixture().await;
        let session = Uuid::new_v4();
        let request = tokio::spawn(get(&fixture, session).send());
        answer(
            &mut fixture,
            ready(1000, 0, 999, false),
            vec![vec![1; 400]],
            true,
        )
        .await;
        // Depending on timing the failure reaches the client with the headers or the body.
        match request.await.unwrap() {
            Ok(response) => assert!(response.bytes().await.is_err()),
            Err(error) => assert!(error.is_request()),
        }

        for (header, status) in [
            (ready(10, 5, 2, true), StatusCode::BAD_GATEWAY),
            (ready(10, 0, 10, false), StatusCode::BAD_GATEWAY),
            (FileDownloadHeader::NotFound, StatusCode::NOT_FOUND),
            (FileDownloadHeader::Changed, StatusCode::GONE),
            (FileDownloadHeader::Busy, StatusCode::SERVICE_UNAVAILABLE),
            (
                FileDownloadHeader::RangeNotSatisfiable { size: 10 },
                StatusCode::RANGE_NOT_SATISFIABLE,
            ),
        ] {
            let request = tokio::spawn(get(&fixture, session).send());
            answer(&mut fixture, header, vec![], false).await;
            assert_eq!(request.await.unwrap().unwrap().status(), status);
        }
    }

    #[test]
    fn content_disposition_keeps_the_exact_name_and_a_safe_fallback() {
        assert_eq!(
            content_disposition("clip 1.mp4"),
            "attachment; filename=\"clip 1.mp4\"; filename*=UTF-8''clip%201.mp4"
        );
        assert_eq!(
            content_disposition("회의 \"녹화\".mov"),
            "attachment; filename=\"__ ____.mov\"; filename*=UTF-8''%ED%9A%8C%EC%9D%98%20%22%EB%85%B9%ED%99%94%22.mov"
        );
    }
}
