//! Standalone Wry browser views. They are not Tauri WebViews and never receive Tauri IPC.
use serde::{Deserialize, Serialize};
use std::{borrow::Cow, cell::RefCell, collections::HashMap, rc::Rc};
use tauri::{Manager, WebviewWindow};
use url::Url;

use crate::i18n::Phrase;
use uuid::Uuid;
use wry::{
    NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder,
    dpi::{LogicalPosition, LogicalSize},
    http,
};

const FILE_SCHEME: &str = "stoa-html";
#[cfg(target_os = "macos")]
const FILE_ORIGIN: &str = "stoa-html://document";
#[cfg(windows)]
const FILE_ORIGIN: &str = "http://stoa-html.document";
/// The browser Panes' WebKit data store. macOS 14 is the first with stores apart from the default
/// one, which Stoa's own WebView uses; the app's minimum system version keeps that true.
#[cfg(target_os = "macos")]
const BROWSER_STORE: [u8; 16] = *b"stoa-browser\x00\x00\x00\x01";
const MAX_DOCUMENT: usize = 8 * 1024 * 1024;
const DOCUMENT_POLICY: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'";

thread_local! {
    // Wry views and their delegates are owned and destroyed on the UI thread.
    static BROWSERS: RefCell<HashMap<Uuid, BrowserSlot>> = RefCell::new(HashMap::new());
}

enum BrowserSlot {
    Creating(Rc<()>),
    Ready(Rc<Browser>),
}

#[derive(Deserialize)]
pub(crate) struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// The radii the view's corners take from the Pane that clips it, in the order top-left,
    /// top-right, bottom-right and bottom-left. The Pane's CSS clip cannot reach a native view.
    radii: [f64; 4],
}

impl Bounds {
    fn rect(&self) -> Result<Rect, String> {
        if ![self.x, self.y, self.width, self.height]
            .iter()
            .chain(&self.radii)
            .all(|n| n.is_finite() && n.abs() <= 32_768.0)
            || self.width <= 0.0
            || self.height <= 0.0
            || self.radii.iter().any(|radius| *radius < 0.0)
        {
            return Err("invalid browser bounds".into());
        }
        Ok(Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width, self.height).into(),
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Action {
    Navigate { url: String },
    Html { html: String },
    Layout { bounds: Option<Bounds> },
    Status,
    Close,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    url: Option<String>,
    loading: bool,
    focused: bool,
    failed: bool,
    error: Option<String>,
}

#[derive(Default)]
struct Document {
    html: Option<HtmlDocument>,
    status: Status,
}

impl Document {
    fn report_error(&mut self, popup: bool) {
        if !popup {
            self.status.loading = false;
            self.status.failed = true;
            self.status.url = None;
        }
        self.status.error = Some(if popup {
            Phrase::PopupNeedsExternalBrowser.text().into()
        } else {
            Phrase::PageLoadFailed.text().into()
        });
    }
}

struct HtmlDocument {
    path: String,
    bytes: Vec<u8>,
}

impl HtmlDocument {
    fn allows(&self, address: &str) -> bool {
        Url::parse(address).is_ok_and(|url| {
            let origin = &url[..url::Position::BeforePath];
            matches!(origin, "stoa-html://document" | "http://stoa-html.document")
                && url.path() == self.path
        })
    }
}

struct Browser {
    view: WebView,
    document: Rc<RefCell<Document>>,
}

fn remote_url(address: &str) -> Result<Url, String> {
    let url = Url::parse(address).map_err(|_| Phrase::InvalidWebAddress.text().to_owned())?;
    let allowed_host = match url.host() {
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.');
            (!host.ends_with(".localhost")
                || (cfg!(debug_assertions) && host.ends_with(".stoa.localhost")))
                && !matches!(host, "localhost" | "stoa-html.document")
        }
        Some(url::Host::Ipv4(ip)) => !ip.is_loopback() && !ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => {
            !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip
                    .to_ipv4_mapped()
                    .is_some_and(|ip| ip.is_loopback() || ip.is_unspecified())
        }
        None => false,
    };
    if matches!(url.scheme(), "http" | "https")
        && allowed_host
        && url.username().is_empty()
        && url.password().is_none()
    {
        Ok(url)
    } else {
        Err(Phrase::AddressNotDirect.text().into())
    }
}

impl Browser {
    fn create(window: &WebviewWindow, _pane_id: Uuid) -> Result<Self, String> {
        let document = Rc::new(RefCell::new(Document::default()));
        let decide = Rc::clone(&document);
        let loading = Rc::clone(&document);
        let content = Rc::clone(&document);
        let popup = Rc::clone(&document);
        // Every browser Pane on this device shares one lasting profile, kept apart from Stoa's own
        // WebView, so sites keep their sign-ins like in an ordinary browser.
        #[cfg(windows)]
        let mut context = wry::WebContext::new(Some(
            window
                .app_handle()
                .path()
                .app_local_data_dir()
                .map_err(|error| format!("{}: {error}", Phrase::BrowserProfileUnavailable.text()))?
                .join("BrowserProfile"),
        ));
        #[cfg(windows)]
        let builder = WebViewBuilder::new_with_web_context(&mut context);
        #[cfg(target_os = "macos")]
        let builder = {
            use wry::WebViewBuilderExtDarwin;
            WebViewBuilder::new().with_data_store_identifier(BROWSER_STORE)
        };
        let view = builder
            .with_visible(false)
            .with_focused(false)
            .with_custom_protocol(FILE_SCHEME.into(), move |_, request| {
                let page = content.borrow();
                let body = page.html.as_ref().filter(|html| {
                    request.uri().host() == Some("document") && request.uri().path() == html.path
                });
                http::Response::builder()
                    .status(if body.is_some() { 200 } else { 404 })
                    .header("content-type", "text/html; charset=utf-8")
                    .header("content-security-policy", DOCUMENT_POLICY)
                    .header("cache-control", "no-store")
                    .header("x-content-type-options", "nosniff")
                    .body(body.map_or(Cow::Borrowed(&[] as &[u8]), |body| {
                        Cow::Owned(body.bytes.clone())
                    }))
                    .expect("static preview response")
            })
            .with_navigation_handler(move |address| {
                let mut view = decide.borrow_mut();
                let allowed = if let Some(html) = &view.html {
                    html.allows(&address)
                } else {
                    remote_url(&address).is_ok() || address == "about:blank"
                };
                if !allowed {
                    view.status.error = Some(Phrase::AddressBlocked.text().into());
                    view.status.loading = false;
                }
                allowed
            })
            .with_new_window_req_handler(move |_, _| {
                popup.borrow_mut().report_error(true);
                NewWindowResponse::Deny
            })
            .with_download_started_handler(|_, _| false)
            .with_on_page_load_handler(move |event, url| {
                let mut view = loading.borrow_mut();
                view.status.loading = matches!(event, PageLoadEvent::Started);
                if view.status.loading {
                    view.status.error = None;
                    view.status.failed = false;
                }
                if view.html.is_none() && remote_url(&url).is_ok() {
                    view.status.url = Some(url);
                }
            })
            .build_as_child(window)
            .map_err(|error| format!("{}: {error}", Phrase::BrowserOpenFailed.text()))?;
        #[cfg(target_os = "macos")]
        {
            use objc2::rc::Retained;
            use wry::WebViewExtMacOS;
            unsafe extern "C" {
                fn stoa_browser_configure(
                    webview: *const std::ffi::c_void,
                    report_error: unsafe extern "C" fn(*const std::ffi::c_void, bool),
                    context: *const std::ffi::c_void,
                );
            }
            unsafe extern "C" fn report_error(context: *const std::ffi::c_void, popup: bool) {
                // SAFETY: Browser owns this Rc and detaches its delegate before dropping it.
                let document = unsafe { &*context.cast::<RefCell<Document>>() };
                document.borrow_mut().report_error(popup);
            }
            // SAFETY: this is the live child WKWebView, on the UI thread, before navigation.
            unsafe {
                stoa_browser_configure(
                    Retained::as_ptr(&view.webview()).cast(),
                    report_error,
                    Rc::as_ptr(&document).cast(),
                )
            };
        }
        #[cfg(windows)]
        if let Err(error) = windows_hooks(&view, window, _pane_id, &document) {
            return Err(format!("{}: {error}", Phrase::BrowserSetupFailed.text()));
        }
        Ok(Self { view, document })
    }

    fn is_focused(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            use objc2::rc::Retained;
            use wry::WebViewExtMacOS;
            unsafe extern "C" {
                fn stoa_browser_has_focus(webview: *const std::ffi::c_void) -> bool;
            }
            // SAFETY: a live child WKWebView owned by the main thread.
            unsafe { stoa_browser_has_focus(Retained::as_ptr(&self.view.webview()).cast()) }
        }
        #[cfg(windows)]
        {
            use windows::Win32::{
                Foundation::HWND,
                UI::{Input::KeyboardAndMouse::GetFocus, WindowsAndMessaging::IsChild},
            };
            use wry::WebViewExtWindows;
            let mut parent = HWND::default();
            // SAFETY: both the controller and the HWND are used on their UI thread.
            unsafe {
                if self.view.controller().ParentWindow(&mut parent).is_err() {
                    return false;
                }
                let focus = GetFocus();
                !focus.is_invalid() && (focus == parent || IsChild(parent, focus).as_bool())
            }
        }
    }

    fn round_corners(&self, bounds: &Bounds) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            use objc2::rc::Retained;
            use wry::WebViewExtMacOS;
            unsafe extern "C" {
                fn stoa_browser_round(webview: *const std::ffi::c_void, radii: *const f64);
            }
            // SAFETY: a live child WKWebView on the main thread, and four radii.
            unsafe {
                stoa_browser_round(
                    Retained::as_ptr(&self.view.webview()).cast(),
                    bounds.radii.as_ptr(),
                )
            };
            Ok(())
        }
        #[cfg(windows)]
        {
            windows_round_corners(&self.view, bounds)
                .map_err(|error| format!("{}: {error}", Phrase::BrowserCornersFailed.text()))
        }
    }

    fn status(&self) -> Status {
        let mut status = self.document.borrow().status.clone();
        status.focused = self.is_focused();
        // The native engine also knows in-document History API and fragment navigation.
        if !status.loading
            && !status.failed
            && self.document.borrow().html.is_none()
            && let Ok(url) = self.view.url()
            && remote_url(&url).is_ok()
        {
            status.url = Some(url);
        }
        status
    }

    fn run(&self, action: Action) -> Result<Status, String> {
        let native_error =
            |error: wry::Error| format!("{}: {error}", Phrase::BrowserActionFailed.text());
        match action {
            Action::Navigate { url } => {
                let url = remote_url(&url)?;
                *self.document.borrow_mut() = Document {
                    html: None,
                    status: Status {
                        url: Some(url.to_string()),
                        loading: true,
                        ..Default::default()
                    },
                };
                self.view.load_url(url.as_str()).map_err(native_error)?;
            }
            Action::Html { html } => {
                if html.len() > MAX_DOCUMENT {
                    return Err(Phrase::HtmlPreviewTooLarge.text().into());
                }
                let path = format!("/{}", Uuid::new_v4().simple());
                let url = format!("{FILE_ORIGIN}{path}");
                *self.document.borrow_mut() = Document {
                    html: Some(HtmlDocument {
                        path,
                        bytes: html.into_bytes(),
                    }),
                    status: Status {
                        loading: true,
                        ..Default::default()
                    },
                };
                self.view.load_url(&url).map_err(native_error)?;
            }
            Action::Layout { bounds } => {
                if let Some(bounds) = bounds {
                    self.view.set_bounds(bounds.rect()?).map_err(native_error)?;
                    self.round_corners(&bounds)?;
                    self.view.set_visible(true).map_err(native_error)?;
                } else {
                    self.view.set_visible(false).map_err(native_error)?;
                }
            }
            Action::Status | Action::Close => {}
        }
        Ok(self.status())
    }
}

/// Clips the view's container window to the rounded corners. A window region is in physical pixels
/// and does not follow a resize, so every layout sets it again.
#[cfg(windows)]
fn windows_round_corners(view: &WebView, bounds: &Bounds) -> windows::core::Result<()> {
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Gdi::{
            CombineRgn, CreateEllipticRgn, CreateRectRgn, DeleteObject, RGN_DIFF, SetWindowRgn,
        },
        UI::HiDpi::GetDpiForWindow,
    };
    use wry::WebViewExtWindows;

    let mut container = HWND::default();
    // SAFETY: the controller and its container window are used on their UI thread. Regions
    // passed to SetWindowRgn belong to the system afterwards; the others are deleted here.
    unsafe {
        view.controller().ParentWindow(&mut container)?;
        let scale = f64::from(GetDpiForWindow(container)) / 96.0;
        // As Wry sizes the container in `set_bounds`.
        let width = (bounds.width * scale).round() as i32;
        let height = (bounds.height * scale).round() as i32;
        let limit = width.min(height) / 2;
        let radii = bounds
            .radii
            .map(|radius| ((radius * scale).round() as i32).min(limit));
        if radii.iter().all(|radius| *radius == 0) {
            SetWindowRgn(container, None, true);
            return Ok(());
        }
        let region = CreateRectRgn(0, 0, width, height);
        for (index, radius) in radii.into_iter().enumerate() {
            if radius == 0 {
                continue;
            }
            let (right, bottom) = (matches!(index, 1 | 2), matches!(index, 2 | 3));
            let x = if right { width - radius } else { 0 };
            let y = if bottom { height - radius } else { 0 };
            let ellipse_x = if right { width - 2 * radius } else { 0 };
            let ellipse_y = if bottom { height - 2 * radius } else { 0 };
            let corner = CreateRectRgn(x, y, x + radius, y + radius);
            let ellipse = CreateEllipticRgn(
                ellipse_x,
                ellipse_y,
                ellipse_x + 2 * radius + 1,
                ellipse_y + 2 * radius + 1,
            );
            CombineRgn(Some(corner), Some(corner), Some(ellipse), RGN_DIFF);
            CombineRgn(Some(region), Some(region), Some(corner), RGN_DIFF);
            let _ = DeleteObject(corner.into());
            let _ = DeleteObject(ellipse.into());
        }
        SetWindowRgn(container, Some(region), true);
    }
    Ok(())
}

#[cfg(windows)]
fn windows_hooks(
    view: &WebView,
    owner: &WebviewWindow,
    pane_id: Uuid,
    document: &Rc<RefCell<Document>>,
) -> windows::core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{AcceleratorKeyPressedEventHandler, NavigationCompletedEventHandler};
    use windows::{
        Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT},
        core::{BOOL, Interface},
    };
    use wry::WebViewExtWindows;

    let owner = owner.clone();
    let document = Rc::clone(document);
    let mut token = 0;
    let core = view.webview();
    // SAFETY: the view is live and all COM calls and callbacks use its UI thread.
    unsafe {
        core.Settings()?
            .cast::<ICoreWebView2Settings3>()?
            .SetAreBrowserAcceleratorKeysEnabled(false)?;
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut success = BOOL::default();
                args.IsSuccess(&mut success)?;
                if !success.as_bool() {
                    let mut error = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    args.WebErrorStatus(&mut error)?;
                    if error != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                        document.borrow_mut().report_error(false);
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        view.controller().add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    || GetKeyState(i32::from(VK_CONTROL.0)) >= 0
                    || GetKeyState(i32::from(VK_MENU.0)) < 0
                {
                    return Ok(());
                }
                let mut key = 0;
                args.VirtualKey(&mut key)?;
                let shift = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
                let action = match (key, shift) {
                    (0x4e, false) => "newWorkspace",
                    (0x54, false) => "newTab",
                    (0x54, true) => "reopenClosed",
                    (0x57, false) => "closePane",
                    (0xdc, false) => "splitHorizontal",
                    (0xbd, false) => "splitVertical",
                    (0xbc, false) => "settings",
                    (0x09, false) | (0x22, false) => "nextTab",
                    (0x09, true) | (0x21, false) => "previousTab",
                    _ => return Ok(()),
                };
                args.SetHandled(true)?;
                let mut key_state = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                args.PhysicalKeyStatus(&mut key_state)?;
                if !key_state.WasKeyDown.as_bool() {
                    let owner = owner.clone();
                    // Tauri runs tasks inline on the UI thread. Post from a worker so WebView2
                    // can return from the accelerator callback before we call the app view.
                    tauri::async_runtime::spawn(async move {
                        let window = owner.clone();
                        let _ = owner.run_on_main_thread(move || {
                            if window.url().is_ok_and(|url| crate::origin::is_app_url(window.app_handle(), &url)) {
                                let _ = window.eval(format!(
                                    "window.dispatchEvent(new CustomEvent('stoa-browser-focus',{{detail:'{pane_id}'}}));window.dispatchEvent(new CustomEvent('stoa-app-shortcut',{{detail:'{action}'}}))"
                                ));
                            }
                        });
                    });
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
impl Drop for Browser {
    fn drop(&mut self) {
        use objc2::rc::Retained;
        use wry::WebViewExtMacOS;
        unsafe extern "C" {
            fn stoa_browser_stop(webview: *const std::ffi::c_void);
        }
        // SAFETY: a live child WKWebView owned by the main thread.
        unsafe { stoa_browser_stop(Retained::as_ptr(&self.view.webview()).cast()) };
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn focused_pane() -> Option<Uuid> {
    let browsers = BROWSERS.with(|views| {
        views
            .borrow()
            .iter()
            .filter_map(|(pane, slot)| match slot {
                BrowserSlot::Ready(browser) => Some((*pane, Rc::clone(browser))),
                BrowserSlot::Creating(_) => None,
            })
            .collect::<Vec<_>>()
    });
    browsers
        .into_iter()
        .find_map(|(pane, browser)| browser.is_focused().then_some(pane))
}

pub(crate) fn close_all() {
    let browsers = BROWSERS.with(|views| std::mem::take(&mut *views.borrow_mut()));
    drop(browsers);
}

fn run_browser_action(
    owner: &WebviewWindow,
    pane_id: Uuid,
    action: Action,
) -> Result<Status, String> {
    if matches!(action, Action::Close) {
        let browser = BROWSERS.with(|views| views.borrow_mut().remove(&pane_id));
        let restore_focus =
            matches!(&browser, Some(BrowserSlot::Ready(browser)) if browser.is_focused());
        drop(browser);
        if restore_focus {
            owner
                .as_ref()
                .set_focus()
                .map_err(|error| error.to_string())?;
        }
        return Ok(Status::default());
    }
    let reservation = Rc::new(());
    let existing = BROWSERS.with(|views| {
        let mut views = views.borrow_mut();
        match views.get(&pane_id) {
            Some(BrowserSlot::Ready(browser)) => Ok(Some(Rc::clone(browser))),
            Some(BrowserSlot::Creating(_)) => Err(Phrase::BrowserPaneOpening.text().to_owned()),
            None => {
                if matches!(action, Action::Navigate { .. } | Action::Html { .. }) {
                    if views.len() >= 16 {
                        return Err(Phrase::TooManyBrowserPanes.text().into());
                    }
                    views.insert(pane_id, BrowserSlot::Creating(Rc::clone(&reservation)));
                }
                Ok(None)
            }
        }
    })?;
    if let Some(browser) = existing {
        let restore_focus =
            matches!(action, Action::Layout { bounds: None }) && browser.is_focused();
        let status = browser.run(action)?;
        if restore_focus {
            owner
                .as_ref()
                .set_focus()
                .map_err(|error| error.to_string())?;
        }
        return Ok(status);
    }
    if !matches!(action, Action::Navigate { .. } | Action::Html { .. }) {
        return Ok(Status::default());
    }

    // WebView2 pumps native messages during controller creation. Keep the registry borrow
    // outside all native calls and install only if our reservation still belongs to this Pane.
    let created = Browser::create(owner, pane_id).and_then(|browser| {
        let status = browser.run(action)?;
        Ok((Rc::new(browser), status))
    });
    BROWSERS.with(|views| {
        let mut views = views.borrow_mut();
        if !matches!(views.get(&pane_id), Some(BrowserSlot::Creating(pending)) if Rc::ptr_eq(pending, &reservation)) {
            return Err(Phrase::BrowserPaneClosed.text().into());
        }
        views.remove(&pane_id);
        let (browser, status) = created?;
        views.insert(pane_id, BrowserSlot::Ready(browser));
        Ok(status)
    })
}

#[tauri::command]
pub(crate) async fn browser_pane(
    window: WebviewWindow,
    pane_id: Uuid,
    action: Action,
) -> Result<Status, String> {
    if window.label() != crate::main_window::LABEL {
        return Err("only the main Stoa window may open a browser".into());
    }
    crate::origin::registered_page(
        window.app_handle(),
        &window.url().map_err(|error| error.to_string())?,
    )?;
    let (send, receive) = tokio::sync::oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = send.send(run_browser_action(&owner, pane_id, action));
        })
        .map_err(|error| error.to_string())?;
    receive
        .await
        .map_err(|_| Phrase::BrowserWindowClosed.text().to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_command_only_accepts_web_addresses() {
        for bad in [
            "file:///tmp/site.html",
            "stoa-html://document/preview",
            "data:text/html,test",
            "http://other.localhost:3000/",
            "https://user:password@example.com/",
        ] {
            assert!(remote_url(bad).is_err(), "{bad}");
        }
        assert!(remote_url("https://example.com/").is_ok());
        assert!(remote_url("http://127.0.0.1:3000/").is_err());
        assert!(remote_url("http://[::ffff:127.0.0.1]:3000/").is_err());
    }
}
