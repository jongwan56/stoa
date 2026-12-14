//! Workspace explorer directory listings and file previews.
use super::directory_search::{absolute, blocking, canonical, home};
use super::*;
use base64::Engine;
use serde::Deserialize;
use std::{fs, io, path::Path, time::SystemTime};
use tokio::io::AsyncReadExt;

const OUTSIDE: &str = "Access outside of workspace is not allowed";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadRequest {
    cwd: String,
    #[serde(default = "current_directory")]
    path: String,
    mode: String,
    request_id: String,
    #[serde(default)]
    max_bytes: Option<u64>,
}

fn current_directory() -> String {
    ".".to_owned()
}

pub(super) fn handles(request: &Value) -> bool {
    (request["type"] == "file_explorer_request"
        && (request["mode"] == "list" || request["mode"] == "file"))
        || request["type"] == "fs.file.write.request"
        || matches!(
            request["type"].as_str(),
            Some(
                "fs.entry.create.request"
                    | "fs.entry.rename.request"
                    | "fs.entry.duplicate.request"
                    | "fs.entry.delete.request"
            )
        )
}

pub(super) async fn protocol(request: &Value) -> DaemonResult<Value> {
    if request["type"] == "fs.file.write.request" {
        return edit_response(request).await;
    }
    if request["type"]
        .as_str()
        .is_some_and(|kind| kind.starts_with("fs.entry."))
    {
        return super::workspace_entries::handle(request).await;
    }
    read(request).await
}

pub(super) async fn read(request: &Value) -> DaemonResult<Value> {
    let request: ReadRequest = serde_json::from_value(request.clone()).map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.explorerRequestInvalid",
            error = error
        ))
    })?;
    let cwd = request.cwd.trim();
    let mut payload = json!({
        "cwd": if cwd.is_empty() { &request.cwd } else { cwd },
        "path": request.path, "mode": request.mode, "requestId": request.request_id,
        "file": null, "directory": null, "error": null,
    });
    let result = match resolve(cwd, &request.path).await {
        Ok(path) if request.mode == "list" => blocking(move || list_directory(&path)).await?,
        Ok(path) => read_file(path, request.max_bytes).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(contents) => {
            payload["path"] = contents["path"].clone();
            payload[if request.mode == "list" {
                "directory"
            } else {
                "file"
            }] = contents;
        }
        Err(error) => payload["error"] = json!(error.user_message()),
    }
    Ok(json!({"messages":[{"type":"file_explorer_response","payload":payload}]}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadRequest {
    #[serde(default)]
    preview: bool,
    cwd: String,
    path: String,
    request_id: String,
}

pub(super) async fn download(
    downloads: &crate::file_download::FileDownloads,
    pane: PaneId,
    request: &Value,
) -> DaemonResult<Value> {
    let request: DownloadRequest = serde_json::from_value(request.clone()).map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.downloadRequestInvalid",
            error = error
        ))
    })?;
    let cwd = request.cwd.trim();
    let mut payload = json!({
        "cwd": if cwd.is_empty() { &request.cwd } else { cwd },
        "path": request.path, "requestId": request.request_id,
        "token":null,"fileName":null,"mimeType":null,"size":null,"error":null,
    });
    let result = async {
        let (path, grant, size) = file_grant(cwd, &request.path).await?;
        let (file_name, mime) = (grant.file_name.clone(), grant.mime_type.clone());
        let token = downloads.issue(pane, grant, request.preview).await;
        Ok::<_, DaemonError>((path.relative, token, file_name, mime, size))
    }
    .await;
    match result {
        Ok((path, token, file_name, mime, size)) => {
            payload["path"] = json!(path);
            payload["token"] = json!(token);
            payload["fileName"] = json!(file_name);
            payload["mimeType"] = json!(mime);
            payload["size"] = json!(size);
        }
        Err(error) => payload["error"] = json!(error.user_message()),
    }
    Ok(json!({"messages":[{"type":"file_download_token_response","payload":payload}]}))
}

/// A download of the file `requested` under `cwd`: where it is, what serves it and its size.
async fn file_grant(
    cwd: &str,
    requested: &str,
) -> DaemonResult<(ScopedPath, crate::file_download::Grant, u64)> {
    let path = resolve(cwd, requested).await?;
    let file = crate::file_download::open(&path.physical).await?;
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Err(DaemonError::remote("Requested path is not a file"));
    }
    let (_, mime) = sniff(file, &path.physical).await?;
    let file_name = Path::new(&path.relative)
        .file_name()
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.files.downloadNameUnknown"
            ))
        })?
        .to_string_lossy()
        .into_owned();
    let grant = crate::file_download::Grant {
        absolute_path: path.physical.to_string_lossy().into_owned(),
        file_name,
        mime_type: mime.into(),
    };
    Ok((path, grant, metadata.len()))
}

/// Opens a download of a Host file a link in an Agent Pane names (`{cwd, path}`), at once and for
/// that Pane alone. The link may lead outside the Pane's folder, as it may in the conversation, so
/// the file is read from its own folder.
pub(super) async fn link_download(
    downloads: &crate::file_download::FileDownloads,
    request: &Value,
) -> DaemonResult<Value> {
    let (Some(cwd), Some(path)) = (request["cwd"].as_str(), request["path"].as_str()) else {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.downloadTargetUnknown"
        )));
    };
    let home = home().await;
    let target = absolute(&expand_home(cwd.trim(), &home).join(expand_home(path.trim(), &home)))?;
    let (Some(folder), Some(name)) = (target.parent(), target.file_name()) else {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.downloadFilesOnly"
        )));
    };
    let (_, grant, _) = file_grant(&folder.to_string_lossy(), &name.to_string_lossy()).await?;
    downloads.register(grant, false).await
}

pub(super) struct ScopedPath {
    pub(super) root: PathBuf,
    pub(super) physical: PathBuf,
    pub(super) relative: String,
    pub(super) cwd: PathBuf,
}

pub(super) async fn resolve(cwd: &str, requested: &str) -> DaemonResult<ScopedPath> {
    if cwd.is_empty() {
        return Err(DaemonError::remote("cwd is required"));
    }
    let home = home().await;
    let cwd = expand_home(cwd, &home);
    let requested = expand_home(requested.trim(), &home);
    blocking(move || {
        let cwd = absolute(&cwd)?;
        let visible = absolute(&cwd.join(requested))?;
        let relative = visible
            .strip_prefix(&cwd)
            .map_err(|_| DaemonError::remote(OUTSIDE))?;
        let root = canonical(&cwd)?;
        let physical = canonical(&visible)?;
        if !physical.starts_with(&root) {
            return Err(DaemonError::remote(OUTSIDE));
        }
        Ok(ScopedPath {
            root,
            physical,
            relative: relative_string(relative),
            cwd,
        })
    })
    .await?
}

pub(super) fn expand_home(path: &str, home: &Path) -> PathBuf {
    if path == "~" {
        return home.to_owned();
    }
    path.strip_prefix("~/")
        .map_or_else(|| PathBuf::from(path), |tail| home.join(tail))
}

fn relative_string(path: &Path) -> String {
    if path.as_os_str().is_empty() {
        ".".to_owned()
    } else {
        path.to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/")
    }
}

pub(super) fn timestamp(time: SystemTime) -> String {
    let time = jiff::Timestamp::try_from(time).unwrap_or(jiff::Timestamp::UNIX_EPOCH);
    format!("{time:.3}")
}

fn list_directory(path: &ScopedPath) -> DaemonResult<Value> {
    if !fs::metadata(&path.physical)?.is_dir() {
        return Err(DaemonError::remote("Requested path is not a directory"));
    }
    let mut entries = Vec::new();
    for child in fs::read_dir(&path.physical)? {
        let child = child?;
        let name = child.file_name().to_string_lossy().into_owned();
        let relative = if path.relative == "." {
            name.clone()
        } else {
            relative_string(&Path::new(&path.relative).join(&name))
        };
        let child_type = child.file_type()?;
        let resolved = canonical(&child.path()).and_then(|resolved| {
            if resolved.starts_with(&path.root) {
                fs::metadata(resolved)
            } else {
                Err(io::ErrorKind::NotFound.into())
            }
        });
        let metadata = match resolved {
            Ok(value) => value,
            Err(error) if absent(&error) => continue,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                if child_type.is_symlink() {
                    continue;
                }
                let Ok(metadata) = fs::symlink_metadata(child.path()) else {
                    continue;
                };
                metadata
            }
            Err(error) => return Err(error.into()),
        };
        let modified = timestamp(metadata.modified()?);
        let kind = if child_type.is_dir() {
            "directory"
        } else {
            "file"
        };
        let value = json!({"name":name,"path":relative,"kind":kind,"size":metadata.len(),"modifiedAt":modified});
        entries.push((modified, name, value));
    }
    entries.sort_unstable_by(|(a_time, a_name, _), (b_time, b_name, _)| {
        b_time
            .cmp(a_time)
            .then_with(|| a_name.to_lowercase().cmp(&b_name.to_lowercase()))
            .then_with(|| a_name.cmp(b_name))
    });
    let entries: Vec<_> = entries.into_iter().map(|(_, _, value)| value).collect();
    Ok(json!({"path":path.relative,"entries":entries}))
}

pub(super) fn absent(error: &io::Error) -> bool {
    if matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    ) {
        return true;
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return true;
    }
    false
}

async fn read_file(path: ScopedPath, max: Option<u64>) -> DaemonResult<Value> {
    let file = crate::file_download::open(&path.physical).await?;
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Err(DaemonError::remote("Requested path is not a file"));
    }
    let size = metadata.len();
    let too_large = || DaemonError::remote("File is too large to display");
    if max.is_some_and(|max| max < size) {
        return Err(too_large());
    }
    let ext = extension(&path.physical);
    let kind = known_type(&ext);
    let mut bytes = Vec::new();
    if !matches!(kind, Some(("binary", _))) {
        let limit = max.map_or(u64::MAX, |limit| limit.saturating_add(1));
        file.take(limit).read_to_end(&mut bytes).await?;
        if max.is_some_and(|max| max < bytes.len() as u64) {
            return Err(too_large());
        }
    }
    let (kind, mime_type, content, encoding) = match kind {
        Some(("image", mime)) => (
            "image",
            mime,
            Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
            "base64",
        ),
        Some((_, mime)) => ("binary", mime, None, "none"),
        None if !looks_binary(&bytes) => match String::from_utf8(bytes) {
            Ok(text) => ("text", text_type(&ext), Some(text), "utf-8"),
            Err(_) => ("binary", "application/octet-stream", None, "none"),
        },
        None => ("binary", "application/octet-stream", None, "none"),
    };
    let revision = revision(&metadata);
    let mut result = json!({
        "path":path.relative,"size":size,"modifiedAt":timestamp(metadata.modified()?),
        "revision":revision,"kind":kind,"mimeType":mime_type,"encoding":encoding,
    });
    if let Some(content) = content {
        result["content"] = json!(content);
    }
    Ok(result)
}

#[cfg(unix)]
pub(super) fn revision(metadata: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let nanos = i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec());
    format!(
        "{}:{}:{}:{nanos}",
        metadata.dev(),
        metadata.ino(),
        metadata.len()
    )
}

#[cfg(windows)]
pub(super) fn revision(metadata: &fs::Metadata) -> String {
    use std::os::windows::fs::MetadataExt;
    format!(
        "{}:{}:{}",
        metadata.creation_time(),
        metadata.last_write_time(),
        metadata.file_size()
    )
}

/// Classification for a file version or download. A sample may end in a UTF-8 character.
pub(super) async fn sniff(
    file: tokio::fs::File,
    path: &Path,
) -> DaemonResult<(&'static str, &'static str)> {
    let ext = extension(path);
    if let Some(known) = known_type(&ext) {
        return Ok(known);
    }
    let mut bytes = Vec::new();
    file.take(8192).read_to_end(&mut bytes).await?;
    if looks_binary(&bytes)
        || std::str::from_utf8(&bytes).is_err_and(|error| error.error_len().is_some())
    {
        Ok(("binary", "application/octet-stream"))
    } else {
        Ok(("text", text_type(&ext)))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditRequest {
    cwd: String,
    path: String,
    content: String,
    #[serde(default)]
    content_encoding: EditEncoding,
    expected_modified_at: String,
    expected_revision: Option<String>,
    request_id: String,
}

#[derive(Default, Deserialize)]
enum EditEncoding {
    #[default]
    #[serde(rename = "utf-8")]
    Text,
    #[serde(rename = "base64")]
    Base64,
}

const EDIT_LIMIT: u64 = 1024 * 1024;

async fn edit_response(request: &Value) -> DaemonResult<Value> {
    let request: EditRequest = serde_json::from_value(request.clone()).map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.editRequestInvalid",
            error = error
        ))
    })?;
    let result = edit(&request)
        .await
        .unwrap_or_else(|error| json!({"status":"error","error":error.user_message()}));
    Ok(
        json!({"messages":[{"type":"fs.file.write.response","payload":{
            "result":result,"requestId":request.request_id,
        }}]}),
    )
}

async fn edit(request: &EditRequest) -> DaemonResult<Value> {
    use base64::alphabet::STANDARD;
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    use tokio::io::AsyncWriteExt;

    let binary = matches!(request.content_encoding, EditEncoding::Base64);
    let bytes = if binary {
        let encoded: String = request
            .content
            .chars()
            .filter(|character| !character.is_whitespace())
            .map(|character| match character {
                '-' => '+',
                '_' => '/',
                other => other,
            })
            .collect();
        let decoder = GeneralPurpose::new(
            &STANDARD,
            GeneralPurposeConfig::new()
                .with_decode_padding_mode(DecodePaddingMode::Indifferent)
                .with_decode_allow_trailing_bits(true),
        );
        decoder.decode(encoded).map_err(|error| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.files.editContentInvalid",
                error = error
            ))
        })?
    } else {
        request.content.as_bytes().to_vec()
    };
    let too_large = || edit_error("File is too large to edit", "files.tooLargeToEdit");
    if bytes.len() as u64 > EDIT_LIMIT {
        return Ok(too_large());
    }
    let scoped = match resolve(request.cwd.trim(), &request.path).await {
        Ok(path) => path,
        Err(error) if error.io().is_some_and(absent) => {
            let cwd = absolute(&expand_home(request.cwd.trim(), &home().await))?;
            return Ok(
                json!({"status":"conflict","version":{"status":"missing","cwd":cwd,"path":request.path}}),
            );
        }
        Err(error) => return Err(error),
    };
    let lock = edit_lock(&scoped.physical).await;
    let _editing = lock.lock().await;
    let file = match crate::file_download::open(&scoped.physical).await {
        Ok(file) => file,
        Err(error) if absent(&error) => {
            return Ok(
                json!({"status":"conflict","version":{"status":"missing","cwd":scoped.cwd,"path":request.path}}),
            );
        }
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Ok(edit_error("Requested path is not a file", "files.notAFile"));
    }
    if metadata.len() > EDIT_LIMIT {
        return Ok(too_large());
    }
    if !binary {
        let mut current = Vec::new();
        file.take(EDIT_LIMIT + 1).read_to_end(&mut current).await?;
        if current.len() as u64 > EDIT_LIMIT {
            return Ok(too_large());
        }
        if looks_binary(&current) || std::str::from_utf8(&current).is_err() {
            return Ok(edit_error(
                "Binary files cannot be edited",
                "files.binaryNotEditable",
            ));
        }
    }
    if let Some(conflict) = edit_conflict(request, &scoped, &metadata)? {
        return Ok(conflict);
    }
    let parent = scoped
        .physical
        .parent()
        .expect("an editable file has a parent");
    let temporary = EditTemporary(parent.join(format!(".stoa-{}.tmp", Uuid::new_v4())));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut updated = options.open(&temporary.0).await?;
    updated.write_all(&bytes).await?;
    updated.set_permissions(metadata.permissions()).await?;
    updated.sync_all().await?;
    drop(updated);
    let current = crate::file_download::open(&scoped.physical)
        .await?
        .metadata()
        .await?;
    if let Some(conflict) = edit_conflict(request, &scoped, &current)? {
        return Ok(conflict);
    }
    tokio::fs::rename(&temporary.0, &scoped.physical).await?;
    let metadata = crate::file_download::open(&scoped.physical)
        .await?
        .metadata()
        .await?;
    Ok(json!({
        "status":"written","modifiedAt":timestamp(metadata.modified()?),
        "size":metadata.len(),"revision":revision(&metadata),
    }))
}

struct EditTemporary(PathBuf);

impl Drop for EditTemporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

async fn edit_lock(path: &Path) -> Arc<Mutex<()>> {
    use std::sync::{LazyLock, Weak};
    type Locks = HashMap<PathBuf, Weak<Mutex<()>>>;
    static LOCKS: LazyLock<Mutex<Locks>> = LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut locks = LOCKS.lock().await;
    if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(Mutex::new(()));
    locks.insert(path.into(), Arc::downgrade(&lock));
    lock
}

fn edit_error(error: &str, kind: &str) -> Value {
    json!({"status":"error","error":error,"errorText":{"kind":kind}})
}

fn edit_conflict(
    request: &EditRequest,
    scoped: &ScopedPath,
    metadata: &fs::Metadata,
) -> DaemonResult<Option<Value>> {
    let modified = timestamp(metadata.modified()?);
    let revision = revision(metadata);
    let same = request
        .expected_revision
        .as_deref()
        .filter(|revision| !revision.is_empty())
        .map_or_else(
            || modified == request.expected_modified_at,
            |expected| expected == revision,
        );
    Ok((!same).then(|| {
        json!({"status":"conflict","version":{
            "status":"ready","cwd":scoped.cwd,"path":scoped.relative,
            "size":metadata.len(),"revision":revision,"modifiedAt":modified,
        }})
    }))
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn text_type(ext: &str) -> &'static str {
    if ext == "json" {
        "application/json"
    } else {
        "text/plain"
    }
}

fn known_type(ext: &str) -> Option<(&'static str, &'static str)> {
    Some(match ext {
        "png" => ("image", "image/png"),
        "jpg" | "jpeg" => ("image", "image/jpeg"),
        "gif" => ("image", "image/gif"),
        "webp" => ("image", "image/webp"),
        "svg" => ("image", "image/svg+xml"),
        "pdf" => ("binary", "application/pdf"),
        "zip" => ("binary", "application/zip"),
        "gz" => ("binary", "application/gzip"),
        "mp3" => ("binary", "audio/mpeg"),
        "mp4" => ("binary", "video/mp4"),
        "woff2" => ("binary", "font/woff2"),
        _ => return None,
    })
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.contains(&0) || {
        let controls = bytes
            .iter()
            .filter(|&&byte| (byte < 32 && !matches!(byte, b'\t' | b'\n' | b'\r')) || byte == 127)
            .count();
        controls.saturating_mul(10) > bytes.len().saturating_mul(3)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn explorer_previews_use_file_revisions_and_stay_within_the_workspace() {
        let root = std::env::temp_dir().join(format!("stoa-workspace-files-{}", Uuid::now_v7()));
        let cwd = root.join("workspace");
        fs::create_dir_all(&cwd).unwrap();
        fs::write(cwd.join("sample.json"), "{\"key\":\"한글\"}").unwrap();
        fs::write(root.join("outside.txt"), "private").unwrap();
        std::os::unix::fs::symlink(root.join("outside.txt"), cwd.join("outside")).unwrap();
        std::os::unix::fs::symlink(cwd.join("missing"), cwd.join("dangling")).unwrap();
        let lookup = |mode, path| {
            json!({
                "type":"file_explorer_request","mode":mode,"cwd":cwd,"path":path,"requestId":"lookup"
            })
        };
        let listing = read(&lookup("list", ".")).await.unwrap();
        let entries = &listing["messages"][0]["payload"]["directory"]["entries"];
        assert_eq!(entries.as_array().unwrap().len(), 1);
        assert_eq!(entries[0]["path"], "sample.json");
        let response = read(&lookup("file", "sample.json")).await.unwrap();
        let file = &response["messages"][0]["payload"]["file"];
        assert_eq!(file["content"], "{\"key\":\"한글\"}");
        assert_eq!(file["mimeType"], "application/json");
        assert_eq!(file["modifiedAt"], entries[0]["modifiedAt"]);
        let metadata = fs::metadata(cwd.join("sample.json")).unwrap();
        use std::os::unix::fs::MetadataExt;
        let revision = format!(
            "{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.len(),
            i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec())
        );
        assert_eq!(file["revision"], revision);

        let outside = read(&lookup("file", "outside")).await.unwrap();
        assert_eq!(outside["messages"][0]["payload"]["error"], OUTSIDE);
        let mut limited = lookup("file", "sample.json");
        limited["maxBytes"] = json!(3);
        let error = read(&limited).await.unwrap();
        assert_eq!(
            error["messages"][0]["payload"]["error"],
            "File is too large to display"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opens_a_download_only_for_its_pane_and_only_once() {
        let root = std::env::temp_dir().join(format!("stoa-file-token-{}", Uuid::now_v7()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("content.txt"), "hello").unwrap();
        let downloads = crate::file_download::FileDownloads::default();
        let pane = PaneId::new();
        let response = download(&downloads, pane, &json!({
            "type":"file_download_token_request","cwd":root,"path":"content.txt","requestId":"lookup"
        })).await.unwrap();
        let payload = &response["messages"][0]["payload"];
        assert_eq!(payload["mimeType"], "text/plain");
        assert!(
            downloads
                .consume(PaneId::new(), &payload["token"])
                .await
                .is_err()
        );
        let session = downloads.consume(pane, &payload["token"]).await.unwrap();
        assert_eq!(session["fileName"], "content.txt");
        assert_eq!(session["size"], 5);
        assert!(downloads.consume(pane, &payload["token"]).await.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn opens_a_download_a_link_names_even_outside_the_panes_folder() {
        let root = std::env::temp_dir().join(format!("stoa-link-download-{}", Uuid::now_v7()));
        fs::create_dir_all(root.join("work")).unwrap();
        fs::write(root.join("clip.mp4"), "video").unwrap();
        let downloads = crate::file_download::FileDownloads::default();
        let work = root.join("work");
        let session = link_download(&downloads, &json!({"cwd":work,"path":"../clip.mp4"}))
            .await
            .unwrap();
        assert_eq!(session["fileName"], "clip.mp4");
        assert_eq!(session["size"], 5);
        let absolute = root.join("clip.mp4");
        let session = link_download(&downloads, &json!({"cwd":work,"path":absolute}))
            .await
            .unwrap();
        assert_eq!(session["fileName"], "clip.mp4");
        assert!(
            link_download(&downloads, &json!({"cwd":work,"path":"."}))
                .await
                .is_err()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn concurrent_edits_check_the_revision_and_keep_the_file_mode() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("stoa-file-edit-{}", Uuid::now_v7()));
        fs::create_dir_all(&root).unwrap();
        let file = root.join("tool");
        fs::write(&file, "start").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o750)).unwrap();
        let current = fs::metadata(&file).unwrap();
        let first = json!({
            "type":"fs.file.write.request","cwd":root,"path":"tool","requestId":"first",
            "content":"one","expectedRevision":revision(&current),
            "expectedModifiedAt":timestamp(current.modified().unwrap())
        });
        let mut second = first.clone();
        second["contentEncoding"] = json!("base64");
        second["content"] = json!("dHdv");
        second["requestId"] = json!("second");
        let (one, two) = tokio::join!(protocol(&first), protocol(&second));
        let outcomes = [one.unwrap(), two.unwrap()];
        for status in ["written", "conflict"] {
            assert_eq!(
                outcomes
                    .iter()
                    .filter(
                        |response| response["messages"][0]["payload"]["result"]["status"] == status
                    )
                    .count(),
                1
            );
        }
        assert!(matches!(
            fs::read_to_string(&file).unwrap().as_str(),
            "one" | "two"
        ));
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o750
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }
}
