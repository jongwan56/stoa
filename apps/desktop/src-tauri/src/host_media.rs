//! Direct local-disk preview streaming for media, images and PDFs belonging to this computer's Host.
//!
//! Only the main window while showing this computer's Daemon's Server origin can open a preview
//! handle (`host_media_open`), and only previewable media, image and PDF extensions are allowed.
//! Paths are resolved with the same lexical normalization and canonical scope containment checks as
//! the Daemon, and opened with `O_NOFOLLOW_ANY | O_NONBLOCK` (macOS) /
//! `FILE_FLAG_OPEN_REPARSE_POINT` + final-path verification (Windows) so replacement races and
//! FIFOs cannot bypass validation or hang a worker. Each handle is bound to its opening size and
//! modification time, invalidated on navigation, and served either over the custom `stoa-media`
//! protocol (video, audio, images) or via bounded binary IPC range reads (`host_media_read`, PDFs).
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    fs::{File, OpenOptions},
    io,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};
use tauri::{
    Manager, State, UriSchemeContext, UriSchemeResponder,
    http::{Method, Request, Response, StatusCode, header},
};
use uuid::Uuid;

use crate::i18n::Phrase;

pub(crate) const SCHEME: &str = "stoa-media";
const HOST: &str = "localhost";
const MAX_OPEN_HANDLES: usize = 32;
/// Maximum bytes returned in a single `206 Partial Content` response or binary range IPC read.
const MAX_RANGE_CHUNK: u64 = 2 * 1024 * 1024;
/// Maximum file size served to a non-Range `GET` for media without requiring a `Range` header.
const MAX_FULL_BODY: u64 = 16 * 1024 * 1024;
/// Maximum file size served to a non-Range `GET` for `image/*` elements.
const MAX_FULL_IMAGE_BODY: u64 = 64 * 1024 * 1024;
/// Defense-in-depth CSP attached to `image/svg+xml` responses served by `stoa-media`.
const SVG_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

#[derive(Clone)]
struct MediaEntry {
    file: Arc<File>,
    mime_type: &'static str,
    size: u64,
    modified: Option<SystemTime>,
}

impl MediaEntry {
    fn matches_revision(&self, metadata: &std::fs::Metadata) -> bool {
        metadata.is_file()
            && metadata.len() == self.size
            && metadata.modified().ok() == self.modified
    }

    /// Video, audio and images render via the `stoa-media` protocol; PDFs use binary range IPC
    /// (`host_media_read`) and are never served directly over the custom URI scheme.
    fn is_protocol_streamable(&self) -> bool {
        self.mime_type.starts_with("video/")
            || self.mime_type.starts_with("audio/")
            || self.mime_type.starts_with("image/")
    }

    fn max_full_body(&self) -> u64 {
        if self.mime_type.starts_with("image/") {
            MAX_FULL_IMAGE_BODY
        } else {
            MAX_FULL_BODY
        }
    }
}

#[derive(Default)]
struct Registry {
    generation: u64,
    entries: HashMap<Uuid, MediaEntry>,
    order: VecDeque<Uuid>,
}

impl Registry {
    fn insert_if_generation(
        &mut self,
        expected_generation: u64,
        entry: MediaEntry,
    ) -> Option<Uuid> {
        if self.generation != expected_generation {
            return None;
        }
        if self.entries.len() >= MAX_OPEN_HANDLES {
            while let Some(oldest) = self.order.pop_front() {
                if self.entries.remove(&oldest).is_some() {
                    break;
                }
            }
        }
        let token = Uuid::new_v4();
        self.entries.insert(token, entry);
        self.order.push_back(token);
        Some(token)
    }

    fn get(&self, token: &Uuid) -> Option<MediaEntry> {
        self.entries.get(token).cloned()
    }

    fn remove(&mut self, token: &Uuid) {
        if self.entries.remove(token).is_some() {
            self.order.retain(|id| id != token);
        }
    }

    fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.clear();
        self.order.clear();
    }
}

#[derive(Default)]
pub(crate) struct HostMediaHandles {
    registry: Mutex<Registry>,
}

impl HostMediaHandles {
    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn generation(&self) -> u64 {
        self.lock().generation
    }

    fn insert_if_generation(&self, expected_generation: u64, entry: MediaEntry) -> Option<Uuid> {
        self.lock().insert_if_generation(expected_generation, entry)
    }

    fn get(&self, token: &Uuid) -> Option<MediaEntry> {
        self.lock().get(token)
    }

    fn remove(&self, token: &Uuid) {
        self.lock().remove(token);
    }

    pub(crate) fn clear(&self) {
        self.lock().clear();
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMediaOpenRequest {
    #[serde(default)]
    cwd: Option<String>,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMediaReadRequest {
    token: String,
    start: u64,
    end: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMediaHandle {
    token: String,
    url: String,
    size: u64,
}

/// Maps previewable video, audio, image and PDF extensions to their MIME types. Rejects all other
/// files so this bridge cannot expose arbitrary local files.
pub(crate) fn media_mime_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "mp3" => Some("audio/mpeg"),
        "m4a" => Some("audio/mp4"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "opus" => Some("audio/opus"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "heic" => Some("image/heic"),
        "heif" => Some("image/heif"),
        "tif" | "tiff" => Some("image/tiff"),
        "pdf" => Some("application/pdf"),
        _ => None,
    }
}

fn media_url(token: Uuid) -> String {
    #[cfg(target_os = "macos")]
    {
        format!("{SCHEME}://{HOST}/{token}")
    }
    #[cfg(target_os = "windows")]
    {
        format!("http://{SCHEME}.{HOST}/{token}")
    }
}

fn expand_home(value: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    if value == "~" {
        return home
            .map(Path::to_path_buf)
            .ok_or_else(|| Phrase::HomeNotFound.text().into());
    }
    match value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        Some(rest) => home
            .map(|h| h.join(rest))
            .ok_or_else(|| Phrase::HomeNotFound.text().into()),
        None => Ok(PathBuf::from(value)),
    }
}

/// Lexically normalizes an absolute path (removing `.` and collapsing `..` before symlink
/// resolution), matching the Daemon's `workspace_files::resolve` semantics.
fn lexical_absolute(path: &Path) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let normalized_storage = PathBuf::from(path.to_string_lossy().replace('/', "\\"));
    #[cfg(windows)]
    let path = normalized_storage.as_path();

    if !path.is_absolute() {
        return Err(Phrase::FileLocationUnknown.text().into());
    }
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                result.push(component.as_os_str());
            }
        }
    }
    Ok(result)
}

/// Resolves `path` within `cwd` using the same lexical normalization and canonical containment
/// checks as the Daemon's `workspace_files::resolve`, rejecting escapes and Windows network paths
/// before any symlink to a network share is followed.
fn resolve_scoped_media_path(
    cwd: Option<&str>,
    requested: &str,
    home: Option<&Path>,
) -> Result<PathBuf, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err(Phrase::FileLocationUnknown.text().into());
    }
    let requested_path = expand_home(requested, home)?;
    if let Some(raw_cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        let cwd_expanded = expand_home(raw_cwd, home)?;
        let cwd_abs = lexical_absolute(&cwd_expanded)?;
        let visible = lexical_absolute(&cwd_abs.join(&requested_path))?;
        if !visible.starts_with(&cwd_abs) {
            return Err(Phrase::FileNotFound.text().into());
        }
        let (root, _) = crate::host_files::locate(&cwd_abs)?;
        let (physical, _) = crate::host_files::locate(&visible)?;
        if !physical.starts_with(&root) {
            return Err(Phrase::FileNotFound.text().into());
        }
        Ok(physical)
    } else {
        let visible = lexical_absolute(&requested_path)?;
        let (physical, _) = crate::host_files::locate(&visible)?;
        Ok(physical)
    }
}

/// Opens a canonicalized playable media file without following any replacement symlink along the
/// path or blocking on a replacement FIFO, then validates the opened file descriptor directly.
fn open_verified_media_file(canonical: &Path) -> Result<MediaEntry, String> {
    let mime_type =
        media_mime_type(canonical).ok_or_else(|| Phrase::UnsupportedMediaFile.text().to_owned())?;

    #[cfg(target_os = "macos")]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        // `canonical` contains no symlinks; `O_NOFOLLOW_ANY` rejects replacement symlinks in both
        // intermediate directories and the final component, and `O_NONBLOCK` avoids FIFO hangs.
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
            .open(canonical)
            .map_err(|_| Phrase::FileNotFound.text().to_owned())?
    };

    #[cfg(windows)]
    let file = open_verified_windows_file(canonical)?;

    let metadata = file
        .metadata()
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(Phrase::FileNotFound.text().into());
    }
    Ok(MediaEntry {
        file: Arc::new(file),
        mime_type,
        size: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

#[cfg(windows)]
fn windows_handle_attribute_tag(
    file: &File,
) -> Result<windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TAG_INFO, String> {
    use std::{ffi::c_void, mem::size_of, os::windows::io::AsRawHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_TAG_INFO, FileAttributeTagInfo, GetFileInformationByHandleEx,
    };

    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: `file` owns a valid Win32 handle and `info` has exact size `FILE_ATTRIBUTE_TAG_INFO`.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast::<c_void>(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    }
    .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    Ok(info)
}

#[cfg(windows)]
fn verify_windows_handle_final_path(file: &File, expected_canonical: &Path) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FILE_NAME_NORMALIZED, GETFINALPATHNAMEBYHANDLE_FLAGS, GetFinalPathNameByHandleW,
        VOLUME_NAME_DOS,
    };

    let flags = GETFINALPATHNAMEBYHANDLE_FLAGS(FILE_NAME_NORMALIZED.0 | VOLUME_NAME_DOS.0);
    let handle = HANDLE(file.as_raw_handle());
    let mut buf = vec![0u16; 260];
    loop {
        // SAFETY: `handle` is owned by `file` and `buf` is a writable UTF-16 slice.
        let len = unsafe { GetFinalPathNameByHandleW(handle, &mut buf, flags) } as usize;
        if len == 0 {
            return Err(Phrase::FileNotFound.text().into());
        }
        if len < buf.len() {
            buf.truncate(len);
            break;
        }
        buf.resize(len + 1, 0);
    }
    let raw_final = String::from_utf16(&buf).map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    let plain_final = PathBuf::from(crate::host_files::plain_path(&raw_final)?);
    crate::host_files::reject_remote_drive(&plain_final)?;
    if plain_final != expected_canonical {
        return Err(Phrase::FileNotFound.text().into());
    }
    Ok(())
}

#[cfg(windows)]
fn open_verified_windows_file(canonical: &Path) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    // First open without following a replacement symlink/junction at the final component.
    let probe = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(canonical)
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    let info = windows_handle_attribute_tag(&probe)?;
    let is_reparse = info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0;
    if is_reparse && crate::host_files::is_name_surrogate_reparse_tag(info.ReparseTag) {
        return Err(Phrase::FileNotFound.text().into());
    }
    verify_windows_handle_final_path(&probe, canonical)?;
    if !is_reparse {
        return Ok(probe);
    }

    // Non-name-surrogate reparse point (e.g., locally available cloud-managed file): reopen
    // normally so the OS filter serves its bytes, then re-verify the handle's final path and tag.
    drop(probe);
    crate::host_files::reject_network_reparse_targets(canonical)?;
    let file = OpenOptions::new()
        .read(true)
        .open(canonical)
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    let reopened_info = windows_handle_attribute_tag(&file)?;
    if reopened_info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
        && crate::host_files::is_name_surrogate_reparse_tag(reopened_info.ReparseTag)
    {
        return Err(Phrase::FileNotFound.text().into());
    }
    verify_windows_handle_final_path(&file, canonical)?;
    Ok(file)
}

fn ensure_local_daemon_url(url: tauri::Result<tauri::Url>) -> Result<(), String> {
    let local =
        crate::platform::load_local_daemon().map_err(|_| Phrase::HostSettingsUnreadable.text())?;
    if !url.is_ok_and(|url| crate::origin::is_local_daemon_page(&url, &local.server_url)) {
        return Err(Phrase::FilesOnlyFromLocalServer.text().into());
    }
    Ok(())
}

/// Dispatches `host_media_open` synchronously on the UI thread so the navigation generation is
/// captured before any async task is scheduled (serialized with `PageLoadEvent::Started`), while
/// delegating all filesystem work to `spawn_blocking` via Tauri's async resolver so the UI thread
/// never blocks on slow volumes or cloud providers.
pub(crate) fn dispatch_open(invoke: tauri::ipc::Invoke) -> bool {
    let tauri::ipc::Invoke {
        message, resolver, ..
    } = invoke;
    let webview = message.webview();
    let app = webview.app_handle().clone();
    let open_generation = app.state::<HostMediaHandles>().generation();
    if let Err(error) = ensure_local_daemon_url(webview.url()) {
        resolver.reject(error);
        return true;
    }

    #[derive(Deserialize)]
    struct Payload {
        request: HostMediaOpenRequest,
    }
    let request = match message.payload() {
        tauri::ipc::InvokeBody::Json(value) => serde_json::from_value::<Payload>(value.clone())
            .map(|payload| payload.request)
            .map_err(|error| error.to_string()),
        tauri::ipc::InvokeBody::Raw(_) => Err("expected JSON payload".into()),
    };
    let request = match request {
        Ok(request) => request,
        Err(error) => {
            resolver.reject(error);
            return true;
        }
    };

    resolver.respond_async(async move {
        let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_owned());
        let entry = tokio::task::spawn_blocking(move || -> Result<MediaEntry, String> {
            let canonical =
                resolve_scoped_media_path(request.cwd.as_deref(), &request.path, home.as_deref())?;
            open_verified_media_file(&canonical)
        })
        .await
        .map_err(|error| error.to_string())??;

        ensure_local_daemon_url(webview.url())?;
        let size = entry.size;
        let token = app
            .state::<HostMediaHandles>()
            .insert_if_generation(open_generation, entry)
            .ok_or_else(|| Phrase::FilesOnlyFromLocalServer.text().to_owned())?;
        Ok::<_, tauri::ipc::InvokeError>(HostMediaHandle {
            token: token.to_string(),
            url: media_url(token),
            size,
        })
    });
    true
}

/// Reads an exact bounded `[start, end)` byte range from an open PDF preview handle, validating
/// the handle's opening revision before and after reading so truncated or overwritten files fail
/// loudly. Only PDFs use binary range IPC; media and images stream through `stoa-media://`.
fn read_entry_range(
    entry: &MediaEntry,
    start: u64,
    end: u64,
    max_chunk: u64,
) -> Result<Vec<u8>, String> {
    if entry.mime_type != "application/pdf" {
        return Err(Phrase::UnsupportedMediaFile.text().into());
    }
    if start > end || end > entry.size || (end - start) > max_chunk {
        return Err(Phrase::FileNotFound.text().into());
    }
    let metadata = entry
        .file
        .metadata()
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    if !entry.matches_revision(&metadata) {
        return Err(Phrase::FileNotFound.text().into());
    }
    if start == end {
        return Ok(Vec::new());
    }
    let bytes = read_exact_slice_at(&entry.file, start, (end - start) as usize)
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    if !entry
        .file
        .metadata()
        .is_ok_and(|after| entry.matches_revision(&after))
    {
        return Err(Phrase::FileNotFound.text().into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn host_media_read(
    webview: tauri::Webview,
    handles: State<'_, HostMediaHandles>,
    request: HostMediaReadRequest,
) -> Result<String, String> {
    use base64::Engine as _;

    ensure_local_daemon_url(webview.url())?;
    let token =
        Uuid::parse_str(&request.token).map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    let entry = handles
        .get(&token)
        .ok_or_else(|| Phrase::FileNotFound.text().to_owned())?;
    let start = request.start;
    let end = request.end;
    let bytes =
        tokio::task::spawn_blocking(move || read_entry_range(&entry, start, end, MAX_RANGE_CHUNK))
            .await
            .map_err(|error| error.to_string())??;
    ensure_local_daemon_url(webview.url())?;
    if handles.get(&token).is_none() {
        return Err(Phrase::FileNotFound.text().into());
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

#[tauri::command]
pub fn host_media_close(
    webview: tauri::Webview,
    handles: State<'_, HostMediaHandles>,
    token: String,
) -> Result<(), String> {
    ensure_local_daemon_url(webview.url())?;
    if let Ok(id) = Uuid::parse_str(&token) {
        handles.remove(&id);
    }
    Ok(())
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Vec::new())
        .expect("empty status response")
}

/// Parses a single RFC 9110 byte range (`bytes=start-end`, `bytes=start-`, or `bytes=-suffix`)
/// against `file_len` and clamps its span to `max_chunk` bytes.
fn parse_single_range(header_value: &str, file_len: u64, max_chunk: u64) -> Option<(u64, u64)> {
    if file_len == 0 || max_chunk == 0 {
        return None;
    }
    let (unit, rest) = header_value.split_once('=')?;
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return None;
    }
    let spec = rest.trim();
    if spec.is_empty() || spec.contains(',') {
        return None;
    }
    let (start_str, end_str) = spec.split_once('-')?;
    let (start_str, end_str) = (start_str.trim(), end_str.trim());

    let (start, end) = if start_str.is_empty() {
        let suffix: u64 = end_str.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        (file_len.saturating_sub(suffix), file_len - 1)
    } else if end_str.is_empty() {
        let start: u64 = start_str.parse().ok()?;
        if start >= file_len {
            return None;
        }
        (start, file_len - 1)
    } else {
        let start: u64 = start_str.parse().ok()?;
        let raw_end: u64 = end_str.parse().ok()?;
        if start >= file_len || raw_end < start {
            return None;
        }
        (start, raw_end.min(file_len - 1))
    };

    let clamped_end = end.min(start.saturating_add(max_chunk - 1));
    Some((start, clamped_end))
}

fn read_exact_slice_at(file: &File, offset: u64, len: usize) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    let mut written = 0usize;
    while written < len {
        #[cfg(unix)]
        let read_result = {
            use std::os::unix::fs::FileExt;
            file.read_at(&mut buf[written..], offset + written as u64)
        };
        #[cfg(windows)]
        let read_result = {
            use std::os::windows::fs::FileExt;
            file.seek_read(&mut buf[written..], offset + written as u64)
        };
        match read_result {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "media file changed or shrank during read",
                ));
            }
            Ok(n) => written += n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(buf)
}

fn range_not_satisfiable(file_len: u64) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_RANGE, format!("bytes */{file_len}"))
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Vec::new())
        .expect("416 response")
}

fn with_common_headers(
    mut builder: tauri::http::response::Builder,
    mime_type: &str,
) -> tauri::http::response::Builder {
    builder = builder
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if mime_type == "image/svg+xml" {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, SVG_CSP);
    }
    builder
}

fn serve_file_request(
    entry: &MediaEntry,
    method: &Method,
    range_header: Option<&str>,
    max_chunk: u64,
    max_full_body: u64,
) -> Response<Vec<u8>> {
    if !entry.is_protocol_streamable() {
        return empty_response(StatusCode::NOT_FOUND);
    }
    if *method != Method::GET && *method != Method::HEAD {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::ALLOW, "GET, HEAD")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Vec::new())
            .expect("405 response");
    }

    let Ok(metadata) = entry.file.metadata() else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    if !entry.matches_revision(&metadata) {
        return empty_response(StatusCode::GONE);
    }
    let file_len = entry.size;

    if *method == Method::HEAD {
        return with_common_headers(Response::builder().status(StatusCode::OK), entry.mime_type)
            .header(header::CONTENT_LENGTH, file_len)
            .body(Vec::new())
            .expect("HEAD response");
    }

    if let Some(raw_range) = range_header {
        let Some((start, end)) = parse_single_range(raw_range, file_len, max_chunk) else {
            return range_not_satisfiable(file_len);
        };
        let requested_len = (end - start + 1) as usize;
        let bytes = match read_exact_slice_at(&entry.file, start, requested_len) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                return empty_response(StatusCode::GONE);
            }
            Err(_) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR),
        };
        if !entry
            .file
            .metadata()
            .is_ok_and(|after| entry.matches_revision(&after))
        {
            return empty_response(StatusCode::GONE);
        }
        return with_common_headers(
            Response::builder().status(StatusCode::PARTIAL_CONTENT),
            entry.mime_type,
        )
        .header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{file_len}"),
        )
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(bytes)
        .expect("206 response");
    }

    if file_len == 0 {
        return with_common_headers(Response::builder().status(StatusCode::OK), entry.mime_type)
            .header(header::CONTENT_LENGTH, 0)
            .body(Vec::new())
            .expect("empty 200 response");
    }

    if file_len > max_full_body {
        return range_not_satisfiable(file_len);
    }

    let bytes = match read_exact_slice_at(&entry.file, 0, file_len as usize) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
            return empty_response(StatusCode::GONE);
        }
        Err(_) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR),
    };
    if !entry
        .file
        .metadata()
        .is_ok_and(|after| entry.matches_revision(&after))
    {
        return empty_response(StatusCode::GONE);
    }
    with_common_headers(Response::builder().status(StatusCode::OK), entry.mime_type)
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(bytes)
        .expect("200 response")
}

pub(crate) fn handle_protocol_request(
    ctx: UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if ctx.webview_label() != crate::main_window::LABEL {
        responder.respond(empty_response(StatusCode::FORBIDDEN));
        return;
    }
    let Some(window) = ctx
        .app_handle()
        .get_webview_window(crate::main_window::LABEL)
    else {
        responder.respond(empty_response(StatusCode::FORBIDDEN));
        return;
    };
    if ensure_local_daemon_url(window.url()).is_err() {
        responder.respond(empty_response(StatusCode::FORBIDDEN));
        return;
    }

    let method = request.method().clone();
    if method != Method::GET && method != Method::HEAD {
        responder.respond(
            Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .header(header::ALLOW, "GET, HEAD")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Vec::new())
                .expect("405 response"),
        );
        return;
    }

    let uri = request.uri();
    let token = uri
        .host()
        .filter(|host| *host == HOST)
        .and_then(|_| uri.path().strip_prefix('/'))
        .and_then(|raw| Uuid::parse_str(raw).ok());
    let Some(token) = token else {
        responder.respond(empty_response(StatusCode::NOT_FOUND));
        return;
    };

    let Some(entry) = ctx.app_handle().state::<HostMediaHandles>().get(&token) else {
        responder.respond(empty_response(StatusCode::NOT_FOUND));
        return;
    };

    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    tauri::async_runtime::spawn_blocking(move || {
        let max_full = entry.max_full_body();
        let response = serve_file_request(
            &entry,
            &method,
            range_header.as_deref(),
            MAX_RANGE_CHUNK,
            max_full,
        );
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "stoa-host-media-{label}-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_entry(name: &str, bytes: &[u8]) -> (PathBuf, PathBuf, MediaEntry) {
        let dir = temp_dir("entry");
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        let (canonical, _) = crate::host_files::locate(&path).unwrap();
        let entry = open_verified_media_file(&canonical).unwrap();
        (dir, path, entry)
    }

    #[test]
    fn media_mime_allowlist_accepts_only_playable_extensions() {
        assert_eq!(media_mime_type(Path::new("/a/clip.MP4")), Some("video/mp4"));
        assert_eq!(
            media_mime_type(Path::new("/a/clip.mov")),
            Some("video/quicktime")
        );
        assert_eq!(
            media_mime_type(Path::new("/a/clip.webm")),
            Some("video/webm")
        );
        assert_eq!(
            media_mime_type(Path::new("/a/song.mp3")),
            Some("audio/mpeg")
        );
        assert_eq!(
            media_mime_type(Path::new("/a/song.flac")),
            Some("audio/flac")
        );
        assert_eq!(
            media_mime_type(Path::new("/a/song.opus")),
            Some("audio/opus")
        );
        assert_eq!(media_mime_type(Path::new("/a/shot.PNG")), Some("image/png"));
        assert_eq!(
            media_mime_type(Path::new("/a/vector.svg")),
            Some("image/svg+xml")
        );
        assert_eq!(
            media_mime_type(Path::new("/a/report.PDF")),
            Some("application/pdf")
        );
        assert_eq!(media_mime_type(Path::new("/a/video.mkv")), None);
        assert_eq!(media_mime_type(Path::new("/a/secret.key")), None);
        assert_eq!(media_mime_type(Path::new("/etc/passwd")), None);
    }

    #[test]
    fn image_svg_csp_and_pdf_ipc_range_isolation() {
        let (svg_dir, _, svg_entry) = temp_entry("icon.svg", b"<svg/>");
        let svg_resp = serve_file_request(&svg_entry, &Method::GET, None, 16, MAX_FULL_IMAGE_BODY);
        assert_eq!(svg_resp.status(), StatusCode::OK);
        assert_eq!(svg_resp.headers()[header::CONTENT_TYPE], "image/svg+xml");
        assert_eq!(svg_resp.headers()[header::CONTENT_SECURITY_POLICY], SVG_CSP);
        assert!(read_entry_range(&svg_entry, 0, 2, 16).is_err());

        let (pdf_dir, pdf_path, pdf_entry) = temp_entry("doc.pdf", b"%PDF-1.4\n0123456789");
        // PDFs are never served directly over the custom URI scheme.
        let pdf_uri_resp = serve_file_request(&pdf_entry, &Method::GET, None, 16, MAX_FULL_BODY);
        assert_eq!(pdf_uri_resp.status(), StatusCode::NOT_FOUND);
        // Binary IPC range reads return exact slices and reject invalid/oversized/changed ranges.
        assert_eq!(read_entry_range(&pdf_entry, 0, 8, 16).unwrap(), b"%PDF-1.4");
        assert_eq!(
            read_entry_range(&pdf_entry, 9, 19, 16).unwrap(),
            b"0123456789"
        );
        assert!(read_entry_range(&pdf_entry, 5, 5, 16).unwrap().is_empty());
        assert!(read_entry_range(&pdf_entry, 10, 5, 16).is_err());
        assert!(read_entry_range(&pdf_entry, 0, 100, 16).is_err());
        assert!(read_entry_range(&pdf_entry, 0, 19, 8).is_err());

        std::fs::OpenOptions::new()
            .write(true)
            .open(&pdf_path)
            .unwrap()
            .set_len(5)
            .unwrap();
        assert!(read_entry_range(&pdf_entry, 0, 4, 16).is_err());

        drop(svg_entry);
        drop(pdf_entry);
        let _ = std::fs::remove_dir_all(svg_dir);
        let _ = std::fs::remove_dir_all(pdf_dir);
    }

    #[test]
    fn parse_single_range_handles_open_closed_suffix_and_clamping() {
        assert_eq!(parse_single_range("bytes=0-1", 100, 10), Some((0, 1)));
        assert_eq!(parse_single_range("bytes=0-", 100, 10), Some((0, 9)));
        assert_eq!(parse_single_range("bytes=95-", 100, 10), Some((95, 99)));
        assert_eq!(parse_single_range("bytes=0-500", 100, 10), Some((0, 9)));
        assert_eq!(parse_single_range("bytes=-5", 100, 10), Some((95, 99)));
        assert_eq!(parse_single_range("bytes=-500", 100, 10), Some((0, 9)));
        assert_eq!(parse_single_range("BYTES=10-12", 100, 10), Some((10, 12)));
        assert_eq!(parse_single_range("bytes=100-", 100, 10), None);
        assert_eq!(parse_single_range("bytes=20-10", 100, 10), None);
        assert_eq!(parse_single_range("bytes=-0", 100, 10), None);
        assert_eq!(parse_single_range("bytes=0-1, 2-3", 100, 10), None);
        assert_eq!(parse_single_range("items=0-1", 100, 10), None);
        assert_eq!(parse_single_range("bytes=0-0", 0, 10), None);
    }

    #[test]
    fn serve_file_request_supports_head_ranges_clamping_and_revision_checks() {
        let payload: Vec<u8> = (0..100u8).collect();
        let (dir, path, entry) = temp_entry("clip.mp4", &payload);

        let head = serve_file_request(&entry, &Method::HEAD, None, 16, 64);
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "100");
        assert_eq!(head.headers()[header::ACCEPT_RANGES], "bytes");
        assert!(head.body().is_empty());

        let probe = serve_file_request(&entry, &Method::GET, Some("bytes=0-1"), 16, 64);
        assert_eq!(probe.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(probe.headers()[header::CONTENT_RANGE], "bytes 0-1/100");
        assert_eq!(probe.headers()[header::CONTENT_LENGTH], "2");
        assert_eq!(probe.body(), &[0, 1]);

        let clamped = serve_file_request(&entry, &Method::GET, Some("bytes=10-"), 16, 64);
        assert_eq!(clamped.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(clamped.headers()[header::CONTENT_RANGE], "bytes 10-25/100");
        assert_eq!(clamped.headers()[header::CONTENT_LENGTH], "16");
        assert_eq!(clamped.body(), &payload[10..26]);

        let invalid = serve_file_request(&entry, &Method::GET, Some("bytes=200-300"), 16, 64);
        assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(invalid.headers()[header::CONTENT_RANGE], "bytes */100");

        let too_large_full = serve_file_request(&entry, &Method::GET, None, 16, 64);
        assert_eq!(too_large_full.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        let small_full = serve_file_request(&entry, &Method::GET, None, 16, 128);
        assert_eq!(small_full.status(), StatusCode::OK);
        assert_eq!(small_full.body(), &payload);

        let post = serve_file_request(&entry, &Method::POST, None, 16, 128);
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);

        // Truncating the file in place invalidates the open handle instead of serving short data.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(20)
            .unwrap();
        let after_truncate_range =
            serve_file_request(&entry, &Method::GET, Some("bytes=0-15"), 16, 128);
        assert_eq!(after_truncate_range.status(), StatusCode::GONE);
        let after_truncate_full = serve_file_request(&entry, &Method::GET, None, 16, 128);
        assert_eq!(after_truncate_full.status(), StatusCode::GONE);

        drop(entry);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn registry_evicts_oldest_handle_and_rejects_stale_navigation_generation() {
        let (dir, _, entry) = temp_entry("song.mp3", b"abc");
        let handles = HostMediaHandles::default();
        let gen0 = handles.generation();
        let mut tokens = Vec::new();
        for _ in 0..(MAX_OPEN_HANDLES + 2) {
            tokens.push(handles.insert_if_generation(gen0, entry.clone()).unwrap());
        }
        assert!(handles.get(&tokens[0]).is_none());
        assert!(handles.get(&tokens[1]).is_none());
        assert!(handles.get(&tokens[2]).is_some());
        assert!(handles.get(tokens.last().unwrap()).is_some());

        handles.clear();
        assert!(handles.get(tokens.last().unwrap()).is_none());
        // An in-flight open from before navigation cannot repopulate the registry.
        assert!(handles.insert_if_generation(gen0, entry.clone()).is_none());
        let gen1 = handles.generation();
        assert_ne!(gen0, gen1);
        assert!(handles.insert_if_generation(gen1, entry).is_some());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn scoped_resolution_normalizes_lexically_and_rejects_symlink_escapes_and_non_regular_files() {
        let base = temp_dir("scope");
        let work = base.join("work");
        let outside = base.join("outside");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let inside_clip = work.join("clip.mp4");
        let outside_clip = outside.join("clip.mp4");
        std::fs::write(&inside_clip, b"in").unwrap();
        std::fs::write(&outside_clip, b"out").unwrap();

        // A directory symlink followed by `..` resolves lexically inside `work`, matching Daemon.
        std::os::unix::fs::symlink(&outside, work.join("linkdir")).unwrap();
        let resolved =
            resolve_scoped_media_path(Some(work.to_str().unwrap()), "linkdir/../clip.mp4", None)
                .unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&inside_clip).unwrap());

        // A symlink targeting outside `work` is rejected by canonical containment.
        assert!(
            resolve_scoped_media_path(Some(work.to_str().unwrap()), "linkdir/clip.mp4", None)
                .is_err()
        );
        // Lexical `..` escaping `work` is rejected.
        assert!(
            resolve_scoped_media_path(Some(work.to_str().unwrap()), "../outside/clip.mp4", None)
                .is_err()
        );

        // `open_verified_media_file` rejects both final symlinks and intermediate symlinked
        // directories (`O_NOFOLLOW_ANY`), as well as FIFOs (`O_NONBLOCK`).
        let final_link = work.join("replaced.mp4");
        std::os::unix::fs::symlink(&inside_clip, &final_link).unwrap();
        assert!(open_verified_media_file(&final_link).is_err());

        let through_symlinked_parent = work.join("linkdir").join("clip.mp4");
        assert!(open_verified_media_file(&through_symlinked_parent).is_err());

        let fifo_path = work.join("pipe.mp4");
        let c_path = std::ffi::CString::new(fifo_path.to_str().unwrap()).unwrap();
        // SAFETY: `c_path` is a valid NUL-terminated path for creating a test FIFO.
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
        assert!(open_verified_media_file(&fifo_path).is_err());

        let _ = std::fs::remove_dir_all(base);
    }
}
