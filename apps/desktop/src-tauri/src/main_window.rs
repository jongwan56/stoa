//! The main window around the hosted page: the bundled start page that opens it, the shell color
//! behind it, the window title and, on macOS, hiding instead of closing and full screen.

use std::path::PathBuf;
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindow, window::Color};

pub const LABEL: &str = "main";

/// Main and hidden catalog WebViews share the app profile. WebView2 requires the
/// same environment settings (including the scrollbar style) for this entire profile.
pub fn builder<'a>(
    app: &'a AppHandle,
    label: &str,
    url: WebviewUrl,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let builder = tauri::WebviewWindowBuilder::new(app, label, url);
    #[cfg(windows)]
    let builder = builder
        .scroll_bar_style(tauri::webview::ScrollBarStyle::FluentOverlay)
        .general_autofill_enabled(false);
    builder
}

/// The bundled start page (`apps/desktop/start`) with a query from
/// [`crate::launcher::server_query`]. With a Server it paints the shell color, checks that the
/// Server answers and replaces itself with it, or shows an offline state that retries; without one
/// it lists the Servers.
pub fn start_url(query: &str) -> WebviewUrl {
    WebviewUrl::App(PathBuf::from(format!("index.html{query}")))
}

/// The Web window tone (`--background`) for the system appearance. The window shows it until the
/// page paints, so nothing flashes white.
pub fn shell_color(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(0x0e, 0x0e, 0x10, 0xff),
        _ => Color(0xf2, 0xf2, 0xf3, 0xff),
    }
}

pub fn apply_shell_color(window: &WebviewWindow, theme: Theme) {
    if let Err(error) = window.set_background_color(Some(shell_color(theme))) {
        eprintln!("Window background color unavailable: {error}");
    }
}

/// The native window title for a document title, as shown by the Window menu, Mission Control and
/// the Windows taskbar.
pub fn window_title(document_title: &str) -> String {
    let title: String = document_title
        .chars()
        .filter(|character| !character.is_control())
        .take(256)
        .collect();
    match title.trim() {
        "" => "Stoa".into(),
        title => title.into(),
    }
}

/// Turns off WebView2's browser shortcuts, such as Find, Print, Reload, zoom, DevTools and history
/// navigation, so the window answers keys like an app. Editing and caret keys keep working.
#[cfg(target_os = "windows")]
pub fn disable_browser_accelerator_keys(window: &WebviewWindow) {
    let applied = window.with_webview(|webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows::core::Interface;
        // SAFETY: setup runs these WebView2 calls on the UI thread that owns the controller.
        let result = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
                .and_then(|settings| settings.cast::<ICoreWebView2Settings3>())
                .and_then(|settings| settings.SetAreBrowserAcceleratorKeysEnabled(false))
        };
        if let Err(error) = result {
            eprintln!("WebView2 browser accelerator keys stay enabled: {error}");
        }
    });
    if let Err(error) = applied {
        eprintln!("WebView2 browser accelerator keys stay enabled: {error}");
    }
}

/// Shows, restores and focuses the main window: from the Dock, or before a notification opens its
/// Pane.
pub fn show(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    #[cfg(target_os = "macos")]
    macos::cancel_pending_hide();
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

#[cfg(target_os = "macos")]
pub mod macos {
    use objc2::rc::Retained;
    use objc2_web_kit::WKWebViewConfiguration;
    use std::{
        ffi::c_void,
        sync::{
            OnceLock,
            atomic::{AtomicBool, Ordering},
        },
    };
    use tauri::{AppHandle, Manager, WebviewWindow};

    unsafe extern "C" {
        fn stoa_webview_configuration() -> *mut c_void;
        fn stoa_webview_disable_writing_tools_affordance(webview: *mut c_void);
        fn stoa_webview_clear_background(webview: *mut c_void);
        fn stoa_window_zoom(window: *mut c_void);
        fn stoa_window_observe_full_screen(
            window: *mut c_void,
            callback: extern "C" fn(full_screen: bool, finished: bool),
        );
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();

    /// Set while the window leaves full screen in order to hide. Hiding a full-screen window
    /// would leave its empty Space behind.
    static HIDE_AFTER_FULL_SCREEN: AtomicBool = AtomicBool::new(false);

    /// The main WebView's configuration: WebKit's defaults without Writing Tools, which would put
    /// a button beside every text selection.
    pub fn webview_configuration() -> Retained<WKWebViewConfiguration> {
        // SAFETY: the function returns a new WKWebViewConfiguration the caller owns.
        unsafe { Retained::from_raw(stoa_webview_configuration().cast()) }
            .expect("WKWebViewConfiguration allocates")
    }

    /// Applies native WebView settings and follows full-screen transitions.
    pub fn install(window: &WebviewWindow) -> tauri::Result<()> {
        let _ = APP.set(window.app_handle().clone());
        // SAFETY: setup runs on the main thread, where `with_webview` calls back synchronously
        // with this window's live WKWebView.
        window.with_webview(|webview| unsafe {
            stoa_webview_disable_writing_tools_affordance(webview.inner());
            stoa_webview_clear_background(webview.inner());
        })?;
        let ns_window = window.ns_window()?;
        // SAFETY: `ns_window` is this window's live NSWindow on the main thread; the observer is
        // owned by the window and released with it.
        unsafe { stoa_window_observe_full_screen(ns_window, full_screen_changed) };
        Ok(())
    }

    /// Zooms the window synchronously, so a restored zoom is complete before the window shows.
    pub fn zoom(window: &WebviewWindow) -> tauri::Result<()> {
        let ns_window = window.ns_window()?;
        // SAFETY: called on the main thread with this window's live NSWindow.
        unsafe { stoa_window_zoom(ns_window) };
        Ok(())
    }

    /// Closing the window hides it, so the page keeps delivering notifications; a full-screen
    /// window leaves full screen first.
    pub fn hide(window: &WebviewWindow) {
        if window.is_fullscreen().unwrap_or(false) {
            HIDE_AFTER_FULL_SCREEN.store(true, Ordering::SeqCst);
            let _ = window.set_fullscreen(false);
        } else {
            let _ = window.hide();
        }
    }

    pub(super) fn cancel_pending_hide() {
        HIDE_AFTER_FULL_SCREEN.store(false, Ordering::SeqCst);
    }

    /// Tells the app origin whether the window is in full screen, where AppKit hides the traffic
    /// lights, through `data-native-fullscreen` on the root element.
    pub fn sync_full_screen(window: &WebviewWindow, full_screen: bool) {
        if !window
            .url()
            .is_ok_and(|url| crate::origin::is_app_url(window.app_handle(), &url))
        {
            return;
        }
        // Early in a load the root element may not exist yet; the finished load sets it again.
        let _ = window.eval(format!(
            "document.documentElement?.toggleAttribute('data-native-fullscreen',{full_screen})"
        ));
    }

    extern "C" fn full_screen_changed(full_screen: bool, finished: bool) {
        let Some(window) = APP
            .get()
            .and_then(|app| app.get_webview_window(super::LABEL))
        else {
            return;
        };
        sync_full_screen(&window, full_screen);
        if finished && !full_screen && HIDE_AFTER_FULL_SCREEN.swap(false, Ordering::SeqCst) {
            // Hide on a later main-thread turn, once AppKit has finished the transition.
            let hidden = window.clone();
            let _ = window.run_on_main_thread(move || {
                let _ = hidden.hide();
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_url_carries_the_origin_as_one_query_value() {
        let WebviewUrl::App(path) = start_url(&crate::launcher::server_query(
            "http://127.0.0.1:5180",
            None,
        )) else {
            panic!("the start page is a bundled asset");
        };
        assert_eq!(
            path.to_str(),
            Some("index.html?origin=http%3A%2F%2F127.0.0.1%3A5180")
        );
        let page = url::Url::parse("tauri://localhost")
            .unwrap()
            .join(path.to_str().unwrap())
            .unwrap();
        assert_eq!(page.path(), "/index.html");
        assert_eq!(
            page.query_pairs().collect::<Vec<_>>(),
            [("origin".into(), "http://127.0.0.1:5180".into())]
        );
    }

    #[test]
    fn window_title_falls_back_and_drops_control_characters() {
        assert_eq!(window_title("작업 · Stoa"), "작업 · Stoa");
        assert_eq!(window_title("  \n\t "), "Stoa");
        assert_eq!(window_title(""), "Stoa");
        assert_eq!(window_title("A\u{0}B\nC"), "ABC");
        assert_eq!(window_title(&"가".repeat(300)).chars().count(), 256);
    }
}
