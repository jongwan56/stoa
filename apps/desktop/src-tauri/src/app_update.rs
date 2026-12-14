//! Updating the installed app from inside it, when the person asks for it on the About settings page.
//!
//! The page's own Server says whether a newer signed package exists for this platform
//! (`/api/releases/desktop/<platform>/update`), and the updater plugin downloads it, checks its
//! signature against the public key built into this app, installs it and restarts. The page gets
//! only these two commands, never the plugin's own JavaScript permissions.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{Manager, State, WebviewWindow, ipc::Channel};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

/// The release platform this build installs from, as the Server names it.
const PLATFORM: Option<&str> = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("macos-arm64")
} else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
    Some("windows-x64")
} else {
    None
};

/// Whether this process can replace itself: a release platform, run from an installed app (a
/// macOS `.app` bundle, or the program the Windows installer put in place) rather than from a
/// build directory.
pub(crate) fn supported() -> bool {
    PLATFORM.is_some() && installed()
}

#[cfg(target_os = "macos")]
fn installed() -> bool {
    std::env::current_exe().is_ok_and(|path| {
        path.parent()
            .is_some_and(|dir| dir.ends_with("Contents/MacOS"))
            && path
                .ancestors()
                .nth(3)
                .is_some_and(|bundle| bundle.extension().is_some_and(|ext| ext == "app"))
    })
}

#[cfg(target_os = "windows")]
fn installed() -> bool {
    tauri::utils::platform::bundle_type() == Some(tauri::utils::config::BundleType::Nsis)
}

/// The update a check found, kept for the install that follows it, with the Server it came from.
#[derive(Default)]
pub struct AppUpdates {
    found: Mutex<Option<(String, Update)>>,
    installing: AtomicBool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateFound {
    version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AppUpdateEvent {
    /// Bytes downloaded so far, of `total` when the Server states it.
    Progress { downloaded: u64, total: Option<u64> },
    /// The package is downloaded and its signature checked. On Windows the installer takes over
    /// and closes this app.
    Installing,
    /// Installed; the app starts again as the new version.
    Restarting,
}

/// Why an update did not happen, for the page to explain.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateError {
    code: &'static str,
    message: String,
}

impl AppUpdateError {
    fn new(code: &'static str, message: impl ToString) -> Self {
        let message = message.to_string();
        eprintln!("App update {code}: {message}");
        Self { code, message }
    }
}

impl From<tauri_plugin_updater::Error> for AppUpdateError {
    fn from(error: tauri_plugin_updater::Error) -> Self {
        use tauri_plugin_updater::Error;
        let code = match &error {
            Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) => "signature",
            Error::Reqwest(_) | Error::Network(_) => "network",
            Error::ReleaseNotFound
            | Error::Serialization(_)
            | Error::TargetNotFound(_)
            | Error::TargetsNotFound(_) => "unavailable",
            Error::Io(io) if io.kind() == std::io::ErrorKind::PermissionDenied => "permission",
            _ => "install",
        };
        Self::new(code, error)
    }
}

fn endpoint(origin: &str, platform: &str) -> Result<url::Url, AppUpdateError> {
    let mut url = url::Url::parse(origin)
        .and_then(|origin| origin.join(&format!("/api/releases/desktop/{platform}/update")))
        .map_err(|error| AppUpdateError::new("unavailable", error))?;
    url.query_pairs_mut()
        .append_pair("current", env!("STOA_DESKTOP_VERSION"));
    Ok(url)
}

/// Asks the calling page's Server for a newer package for this platform. Returns its version,
/// or `None` when the Server has nothing newer.
#[tauri::command]
pub async fn app_update_check(
    window: WebviewWindow,
    updates: State<'_, AppUpdates>,
) -> Result<Option<AppUpdateFound>, AppUpdateError> {
    let platform = PLATFORM
        .filter(|_| supported())
        .ok_or_else(|| AppUpdateError::new("unsupported", "this app cannot update itself"))?;
    let page = window
        .url()
        .map_err(|_| AppUpdateError::new("denied", "window unavailable"))?;
    let origin = crate::origin::registered_page(window.app_handle(), &page)
        .map_err(|error| AppUpdateError::new("denied", error))?;
    let update = window
        .app_handle()
        .updater_builder()
        .endpoints(vec![endpoint(&origin, platform)?])?
        .timeout(std::time::Duration::from_secs(30))
        .build()?
        .check()
        .await?;
    let found = update.as_ref().map(|update| AppUpdateFound {
        version: update.version.clone(),
    });
    *updates.found.lock().await = update.map(|update| (origin, update));
    Ok(found)
}

/// Downloads the update the last check found, checks its signature, installs it and restarts
/// the app as the new version. On Windows the installer closes the app and opens it again.
#[tauri::command]
pub async fn app_update_install(
    window: WebviewWindow,
    version: String,
    on_event: Channel<AppUpdateEvent>,
    updates: State<'_, AppUpdates>,
) -> Result<(), AppUpdateError> {
    let page = window
        .url()
        .map_err(|_| AppUpdateError::new("denied", "window unavailable"))?;
    let origin = crate::origin::registered_page(window.app_handle(), &page)
        .map_err(|error| AppUpdateError::new("denied", error))?;
    if updates.installing.swap(true, Ordering::SeqCst) {
        return Err(AppUpdateError::new(
            "busy",
            "an update is already being installed",
        ));
    }
    let result = install(&window, &origin, &version, &on_event, &updates).await;
    updates.installing.store(false, Ordering::SeqCst);
    result
}

async fn install(
    window: &WebviewWindow,
    origin: &str,
    version: &str,
    on_event: &Channel<AppUpdateEvent>,
    updates: &AppUpdates,
) -> Result<(), AppUpdateError> {
    let update = match updates.found.lock().await.take() {
        Some((from, update)) if from == origin && update.version == version => update,
        _ => {
            return Err(AppUpdateError::new(
                "unavailable",
                "no checked update of this version",
            ));
        }
    };
    let mut downloaded = 0u64;
    let mut reported = 0u64;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                // About a hundred steps, however large the package.
                let step = total.map_or(1 << 20, |total| (total / 100).max(1));
                if downloaded - reported >= step || total == Some(downloaded) {
                    reported = downloaded;
                    let _ = on_event.send(AppUpdateEvent::Progress { downloaded, total });
                }
            },
            || {},
        )
        .await?;
    let _ = on_event.send(AppUpdateEvent::Installing);
    // The Windows installer ends this process without the exit events that save the window.
    let app = window.app_handle().clone();
    if let Some(state) = app.try_state::<crate::window_state::WindowState>() {
        state.observe(window);
        state.save();
    }
    tokio::task::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|error| AppUpdateError::new("install", error))??;
    let _ = on_event.send(AppUpdateEvent::Restarting);
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_the_page_server_for_this_platform_and_version() {
        let url = endpoint("https://stoa.example", "macos-arm64").unwrap();
        assert_eq!(
            url.as_str(),
            format!(
                "https://stoa.example/api/releases/desktop/macos-arm64/update?current={}",
                env!("STOA_DESKTOP_VERSION")
            )
        );
    }
}
