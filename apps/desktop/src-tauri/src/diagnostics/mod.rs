//! Content-free flight recorder for the Desktop shell. Windows collection runs independently
//! of both Tauri's UI thread and the WebView renderer; the browser probe never changes input.

#[cfg(any(windows, test))]
mod policy;
#[cfg(any(windows, test))]
mod storage;
#[cfg(windows)]
pub mod windows;

use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSample {
    pub sequence: u32,
    pub visible: bool,
    pub focused: bool,
    pub pointer_down: u32,
    pub wheel: u32,
    pub key_down: u32,
    pub click: u32,
    pub scroll: u32,
    pub prevented: u32,
    pub frames: u32,
    pub lag_ms: u32,
    pub frame_gap_ms: u32,
    pub errors: u32,
    pub rejections: u32,
    pub body_pointer_blocked: bool,
    pub root_inert: bool,
    pub modal_count: u16,
    pub hit_inert: bool,
    pub hit_pointer_blocked: bool,
    pub hit_overlay: bool,
    pub pointer_captured: bool,
}

/// The browser probe, which runs in the main frame of every page but the bundled start page. The
/// window's script is fixed when it is built, while Servers are added and chosen later, so the
/// probe cannot know which origins are Servers: only a registered Server's page may report
/// (`server-bridge`, and `origin::may_invoke` for a removed one), and the monitor expects reports only while one is shown
/// (`windows::navigation`).
#[cfg(any(windows, test))]
pub fn browser_script() -> String {
    let host =
        serde_json::to_string(crate::origin::WINDOWS_START_PAGE_HOST).expect("a host serializes");
    include_str!("browser.js").replace("\"__STOA_START_PAGE_HOST__\"", &host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_probe_skips_only_the_start_page() {
        let script = browser_script();
        assert!(script.contains(r#"location.hostname === "tauri.localhost""#));
        assert!(!script.contains("__STOA_START_PAGE_HOST__"));
    }

    #[test]
    fn rejects_content_and_unbounded_counters_at_the_native_boundary() {
        let mut value = serde_json::to_value(BrowserSample::default()).unwrap();
        value["prompt"] = serde_json::json!("private content");
        assert!(serde_json::from_value::<BrowserSample>(value).is_err());
        let mut value = serde_json::to_value(BrowserSample::default()).unwrap();
        value["keyDown"] = serde_json::json!(u64::MAX);
        assert!(serde_json::from_value::<BrowserSample>(value).is_err());
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[tauri::command]
pub fn diagnostics_heartbeat(window: tauri::WebviewWindow, sample: BrowserSample) {
    // The command handler admits only a registered Server's page (`origin::may_invoke`). The probe
    // is injected only on Windows.
    if window.label() != "main" {
        return;
    }
    #[cfg(windows)]
    windows::browser_sample(sample);
    #[cfg(not(windows))]
    let _ = sample;
}
