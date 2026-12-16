#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() {
    eprintln!("Stoa Desktop supports macOS and Windows");
}

#[cfg(target_os = "macos")]
mod shortcuts;
#[cfg(target_os = "macos")]
mod traffic_lights;

#[cfg(any(target_os = "windows", test))]
#[cfg_attr(not(windows), expect(dead_code))]
mod windows_titlebar;

#[cfg(any(target_os = "macos", target_os = "windows", test))]
#[cfg_attr(not(windows), expect(dead_code))]
mod diagnostics;

#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod host_files;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod host_media;

#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod i18n;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod main_window;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod notifications;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod deep_link;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod origin;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod launcher;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod daemon_picker;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod browser_pane;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod system_activity;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod webview_metrics;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod window_state;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod agent_transport;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod app_update;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod control_transport;

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod platform {
    use std::{
        collections::HashMap,
        sync::{Arc, RwLock},
    };

    use directories::BaseDirs;
    use serde::{Deserialize, Serialize};
    use stoa_domain::{DaemonId, PaneId};
    use stoa_protocol::{
        TERMINAL_HEADER_LEN, TERMINAL_MAX_PAYLOAD, TerminalFrame, TerminalFrameKind,
    };
    use tauri::{Manager, State, WebviewWindow, ipc::Channel};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        sync::{Mutex, mpsc},
    };
    use uuid::Uuid;

    const MAX_STREAM_FRAME: usize = TERMINAL_HEADER_LEN + TERMINAL_MAX_PAYLOAD;

    #[tauri::command]
    fn external_url_open(url: String, app_link: Option<bool>) -> Result<(), String> {
        #[cfg(windows)]
        let _operation = crate::diagnostics::windows::operation(2);
        let parsed = external_url(&url, app_link == Some(true))?;
        open_external_url(&parsed)
    }

    fn external_url(url: &str, app_link: bool) -> Result<url::Url, String> {
        let parsed = url::Url::parse(url).map_err(|_| "invalid URL".to_string())?;
        let scheme = parsed.scheme();
        if matches!(scheme, "http" | "https" | "mailto") {
            return Ok(parsed);
        }
        if !app_link
            || scheme.len() < 2
            || scheme.starts_with("ms-")
            || scheme.starts_with("chrome-")
            || matches!(
                scheme,
                "file"
                    | "smb"
                    | "afp"
                    | "nfs"
                    | "cifs"
                    | "javascript"
                    | "vbscript"
                    | "data"
                    | "blob"
                    | "about"
                    | "chrome"
                    | "edge"
                    | "moz-extension"
                    | "resource"
                    | "view-source"
                    | "filesystem"
                    | "content"
                    | "intent"
                    | "android-app"
                    | "shell"
                    | "command"
                    | "powershell"
                    | "search"
                    | "search-ms"
                    | "stoa"
                    | "tauri"
                    | "ipc"
                    | "capacitor"
            )
            || url.contains(['\\', '\r', '\n', '\t'])
            || url.to_ascii_lowercase().contains("%0a")
            || url.to_ascii_lowercase().contains("%0d")
        {
            return Err("blocked external address".into());
        }
        Ok(parsed)
    }

    fn open_external_url(parsed: &url::Url) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn stoa_open_external_url(address: *const std::ffi::c_char) -> std::ffi::c_int;
            }
            let address = std::ffi::CString::new(parsed.as_str()).map_err(|e| e.to_string())?;
            // SAFETY: The URL is a live, NUL-terminated UTF-8 string for this synchronous call.
            match unsafe { stoa_open_external_url(address.as_ptr()) } {
                1 => Ok(()),
                0 => Err("NO_HANDLER".into()),
                _ => Err("the link could not be opened".into()),
            }
        }
        #[cfg(target_os = "windows")]
        {
            use windows::{
                Win32::UI::{
                    Shell::{SE_ERR_NOASSOC, ShellExecuteW},
                    WindowsAndMessaging::SW_SHOWNORMAL,
                },
                core::{HSTRING, PCWSTR, w},
            };
            let address = HSTRING::from(parsed.as_str());
            // SAFETY: Both strings live through the call. No arguments or working directory.
            let status = unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    &address,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    SW_SHOWNORMAL,
                )
            }
            .0 as isize;
            match status {
                code if code == SE_ERR_NOASSOC as isize => Err("NO_HANDLER".into()),
                33.. => Ok(()),
                _ => Err("the link could not be opened".into()),
            }
        }
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct NativeEnvironment {
        protocol_major: u16,
        protocol_minor: u16,
        shell_version: &'static str,
        platform: &'static str,
        app_origin: String,
        capabilities: Vec<&'static str>,
        window_chrome: Option<WindowChromeEnvironment>,
        local_daemon_id: Option<DaemonId>,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(crate) struct WindowChromeEnvironment {
        pub(crate) kind: &'static str,
        pub(crate) left_inset: i32,
        pub(crate) right_inset: i32,
        pub(crate) height: i32,
    }

    struct WindowChromeState {
        environment: RwLock<Option<WindowChromeEnvironment>>,
        #[cfg(target_os = "windows")]
        runtime: Option<crate::windows_titlebar::WindowsTitlebarRuntime>,
    }

    impl Default for WindowChromeState {
        fn default() -> Self {
            Self {
                environment: RwLock::new(None),
                #[cfg(target_os = "windows")]
                runtime: None,
            }
        }
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TerminalOpenRequest {
        daemon_id: String,
        pane_id: String,
        attachment_id: String,
        attach_frame: Vec<u8>,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(tag = "type", rename_all = "camelCase")]
    enum TerminalEvent {
        Frame { frame: Vec<u8> },
        Closed,
        Error { code: &'static str },
    }

    #[derive(Default)]
    struct TerminalStreams {
        senders: Arc<Mutex<HashMap<Uuid, mpsc::Sender<Vec<u8>>>>>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(crate) struct LocalDaemonConfig {
        pub(crate) daemon_id: DaemonId,
        pub(crate) server_url: String,
    }

    #[tauri::command]
    fn native_environment(
        window: WebviewWindow,
        window_chrome: State<'_, WindowChromeState>,
    ) -> Result<NativeEnvironment, String> {
        #[cfg(windows)]
        let _operation = crate::diagnostics::windows::operation(1);
        let page = window.url().map_err(|_| "Window unavailable")?;
        let app_origin = crate::origin::registered_page(window.app_handle(), &page)?;
        let mut capabilities = vec![
            "inviteFragmentV1",
            "invitationConfirmV1",
            "windowV1",
            "browserPaneV1",
            "terminalIpcV1",
            "notificationV1",
            "questionNotificationV1",
            "errorNotificationV1",
            "notificationDismissV1",
            "deepLinkV1",
            "agentLoopbackV1",
            "opaqueAgentCarrierV1",
            "appLinkV1",
            "fileOpenV1",
            "localMediaV1",
            "localPreviewV1",
            "serversV1",
            "sealedDaemonPickerV1",
            "processMetricsV1",
            "systemActivityV1",
        ];
        if cfg!(target_os = "macos") {
            capabilities.push("controlSocketV1");
            // The macOS WebView has no download UI; this app saves downloads and reports them.
            capabilities.push("downloadV1");
            capabilities.push("imageDownloadV1");
        }
        if cfg!(target_os = "windows") {
            capabilities.push("systemWindowControlsV1");
        }
        if crate::app_update::supported() {
            capabilities.push("appUpdateV1");
        }
        // Only the Server this computer's Daemon uses learns of it; another Server's pages never
        // reach it directly.
        let local_daemon_id = load_local_daemon()
            .ok()
            .filter(|config| crate::origin::is_local_daemon_page(&page, &config.server_url))
            .map(|config| config.daemon_id);
        Ok(NativeEnvironment {
            protocol_major: 2,
            protocol_minor: 18,
            shell_version: env!("STOA_DESKTOP_VERSION"),
            platform: if cfg!(target_os = "macos") {
                "macos"
            } else {
                "windows"
            },
            app_origin,
            capabilities,
            window_chrome: window_chrome
                .environment
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone(),
            local_daemon_id,
        })
    }

    #[tauri::command]
    async fn terminal_open(
        window: WebviewWindow,
        request: TerminalOpenRequest,
        on_event: Channel<TerminalEvent>,
        streams: State<'_, TerminalStreams>,
    ) -> Result<String, String> {
        let daemon_id = request
            .daemon_id
            .parse::<DaemonId>()
            .map_err(|_| "invalid daemon ID")?;
        let pane_id = request
            .pane_id
            .parse::<PaneId>()
            .map_err(|_| "invalid pane ID")?;
        let attachment_id =
            Uuid::parse_str(&request.attachment_id).map_err(|_| "invalid attachment ID")?;
        let frame =
            TerminalFrame::decode(&request.attach_frame).map_err(|_| "invalid attach frame")?;
        if frame.kind != TerminalFrameKind::Attach
            || frame.pane_id != pane_id
            || frame.attachment_id != attachment_id
        {
            return Err("attach frame identity mismatch".into());
        }
        let local = load_local_daemon().map_err(|error| error.to_string())?;
        if local.daemon_id != daemon_id {
            return Err("target daemon is not local".into());
        }
        if !window
            .url()
            .is_ok_and(|url| crate::origin::is_local_daemon_page(&url, &local.server_url))
        {
            return Err("Only the local Daemon's Server may open its Terminals".into());
        }
        let stream_id = Uuid::now_v7();
        let (sender, receiver) = mpsc::channel(32);
        streams.senders.lock().await.insert(stream_id, sender);
        let senders = Arc::clone(&streams.senders);
        tokio::spawn(async move {
            if run_terminal_stream(daemon_id, request.attach_frame, receiver, &on_event)
                .await
                .is_err()
            {
                let _ = on_event.send(TerminalEvent::Error {
                    code: "disconnected",
                });
            } else {
                let _ = on_event.send(TerminalEvent::Closed);
            }
            senders.lock().await.remove(&stream_id);
        });
        Ok(stream_id.to_string())
    }

    #[tauri::command]
    async fn terminal_send(
        stream_id: String,
        frame: Vec<u8>,
        streams: State<'_, TerminalStreams>,
    ) -> Result<(), String> {
        validate_stream_frame(&frame)?;
        let id = Uuid::parse_str(&stream_id).map_err(|_| "invalid stream ID")?;
        let sender = streams
            .senders
            .lock()
            .await
            .get(&id)
            .cloned()
            .ok_or("terminal stream is closed")?;
        sender
            .send(frame)
            .await
            .map_err(|_| "terminal stream is closed".into())
    }

    #[tauri::command]
    async fn terminal_close(
        stream_id: String,
        streams: State<'_, TerminalStreams>,
    ) -> Result<(), String> {
        let id = Uuid::parse_str(&stream_id).map_err(|_| "invalid stream ID")?;
        streams.senders.lock().await.remove(&id);
        Ok(())
    }

    fn validate_stream_frame(bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_STREAM_FRAME {
            return Err("terminal frame is too large".into());
        }
        TerminalFrame::decode(bytes)
            .map(|_| ())
            .map_err(|_| "terminal frame is invalid".into())
    }

    pub(crate) fn load_local_daemon()
    -> Result<LocalDaemonConfig, Box<dyn std::error::Error + Send + Sync>> {
        let base = BaseDirs::new().ok_or("user directories are unavailable")?;
        #[cfg(target_os = "macos")]
        let path = base.data_dir().join("Stoa/config.json");
        #[cfg(target_os = "windows")]
        let path = base.data_local_dir().join("Stoa/config/config.json");
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let path = base.config_dir().join("stoa/config.json");
        Ok(serde_json::from_slice(&std::fs::read(path)?)?)
    }

    #[cfg(unix)]
    async fn run_terminal_stream(
        _daemon_id: DaemonId,
        attach: Vec<u8>,
        mut outbound: mpsc::Receiver<Vec<u8>>,
        events: &Channel<TerminalEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let base = BaseDirs::new().ok_or("user directories are unavailable")?;
        #[cfg(target_os = "macos")]
        let socket = base.data_dir().join("Stoa/state/terminal.sock");
        #[cfg(not(target_os = "macos"))]
        let socket = base
            .state_dir()
            .unwrap_or(base.data_local_dir())
            .join("stoa/terminal.sock");
        let stream = tokio::net::UnixStream::connect(socket).await?;
        let (mut reader, mut writer) = stream.into_split();
        write_framed(&mut writer, &attach).await?;
        loop {
            tokio::select! {
                frame = read_framed(&mut reader) => events.send(TerminalEvent::Frame { frame: frame? })?,
                frame = outbound.recv() => match frame { Some(frame) => write_framed(&mut writer, &frame).await?, None => return Ok(()) }
            }
        }
    }

    #[cfg(windows)]
    async fn run_terminal_stream(
        daemon_id: DaemonId,
        attach: Vec<u8>,
        mut outbound: mpsc::Receiver<Vec<u8>>,
        events: &Channel<TerminalEvent>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        use tokio::net::windows::named_pipe::ClientOptions;
        let pipe = format!(r"\\.\pipe\stoa-terminal-{daemon_id}");
        let stream = ClientOptions::new().open(pipe)?;
        let (mut reader, mut writer) = tokio::io::split(stream);
        write_framed(&mut writer, &attach).await?;
        loop {
            tokio::select! {
                frame = read_framed(&mut reader) => events.send(TerminalEvent::Frame { frame: frame? })?,
                frame = outbound.recv() => match frame { Some(frame) => write_framed(&mut writer, &frame).await?, None => return Ok(()) }
            }
        }
    }

    async fn read_framed(
        reader: &mut (impl AsyncReadExt + Unpin),
    ) -> Result<Vec<u8>, Box<dyn std::error::Error + Send + Sync>> {
        let length = reader.read_u32().await? as usize;
        if length > MAX_STREAM_FRAME {
            return Err("terminal frame is too large".into());
        }
        let mut frame = vec![0; length];
        reader.read_exact(&mut frame).await?;
        validate_stream_frame(&frame)?;
        Ok(frame)
    }

    async fn write_framed(
        writer: &mut (impl AsyncWriteExt + Unpin),
        frame: &[u8],
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        validate_stream_frame(frame)?;
        writer.write_u32(frame.len() as u32).await?;
        writer.write_all(frame).await?;
        writer.flush().await?;
        Ok(())
    }

    /// Runs the app's commands only for a page that may still use them: a removed Server keeps
    /// its capability until restart ([`crate::origin::may_invoke`]).
    fn registered_pages_only(
        commands: impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
    ) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
        move |invoke| {
            let allowed = {
                let webview = invoke.message.webview_ref();
                webview
                    .url()
                    .is_ok_and(|url| crate::origin::may_invoke(webview.app_handle(), &url))
            };
            if !allowed {
                invoke
                    .resolver
                    .reject("Only a registered Stoa Server may use this");
                return true;
            }
            if invoke.message.command() == "host_media_open" {
                return crate::host_media::dispatch_open(invoke);
            }
            commands(invoke)
        }
    }

    pub fn run(initial_link: Option<crate::deep_link::IncomingLink>) {
        let deep_link_state = crate::deep_link::DeepLinkState::with_initial(initial_link);
        tauri::Builder::default()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .register_asynchronous_uri_scheme_protocol(
                crate::host_media::SCHEME,
                crate::host_media::handle_protocol_request,
            )
            .manage(deep_link_state)
            .manage(crate::launcher::ConfirmedInvitation::default())
            .manage(crate::host_media::HostMediaHandles::default())
            .setup(|app| {
                // Start the Windows pipe listener immediately so links arriving during slow
                // WebView initialization queue in `DeepLinkState` until `mark_window_ready`.
                #[cfg(target_os = "windows")]
                crate::deep_link::windows_instance::spawn_listener(app.handle().clone());
                crate::notifications::initialize(app.handle().clone())?;
                let servers = crate::origin::Servers::load(app.handle())?;
                servers.grant_all(app.handle())?;
                // A cold-start `stoa://` link overrides the last Server; otherwise the last Server
                // shown opens again, or the start page lists them.
                let initial_query = app
                    .state::<crate::deep_link::DeepLinkState>()
                    .take_launch_link()
                    .and_then(|link| crate::deep_link::initial_start_query(&servers, &link))
                    .unwrap_or_else(|| {
                        servers
                            .last()
                            .as_deref()
                            .map(|origin| crate::launcher::server_query(origin, None))
                            .unwrap_or_default()
                    });
                app.manage(servers);
                #[cfg(target_os = "macos")]
                crate::shortcuts::install(app)?;
                let window_state = crate::window_state::WindowState::load(app.handle());
                let saved = window_state.saved();
                app.manage(window_state);
                let window = crate::main_window::builder(
                    app.handle(),
                    crate::main_window::LABEL,
                    crate::main_window::start_url(&initial_query),
                )
                .title("Stoa")
                // Shown once its saved frame and the shell color are applied.
                .visible(false)
                // Deliver external file drops to the shared Web attachment flow.
                .disable_drag_drop_handler()
                .inner_size(1280.0, 820.0)
                .center()
                .resizable(true)
                .on_document_title_changed(|window, title| {
                    let _ = window.set_title(&crate::main_window::window_title(&title));
                });

                #[cfg(target_os = "macos")]
                let window = window
                    .min_inner_size(720.0, 480.0)
                    .decorations(true)
                    .hidden_title(true)
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .with_webview_configuration(crate::main_window::macos::webview_configuration())
                    // Force Touch on a link would open a Safari link preview.
                    .allow_link_preview(false)
                    // Closing only hides the window, and its page keeps delivering agent
                    // notifications; WebKit would otherwise suspend the hidden page.
                    .background_throttling(
                        tauri::utils::config::BackgroundThrottlingPolicy::Disabled,
                    )
                    .on_page_load(|window, payload| {
                        if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                            crate::daemon_picker::dismiss();
                            crate::browser_pane::close_all();
                            window
                                .app_handle()
                                .state::<crate::host_media::HostMediaHandles>()
                                .clear();
                            crate::deep_link::page_load_started(window.app_handle());
                        }
                        if crate::origin::is_app_url(window.app_handle(), payload.url()) {
                            crate::main_window::macos::sync_full_screen(
                                &window,
                                window.is_fullscreen().unwrap_or(false),
                            );
                        }
                    })
                    // WKWebView cancels downloads without a handler. Files go to Downloads under
                    // their own names, and the page learns when each one is saved.
                    .on_download(|webview, event| match event {
                        tauri::webview::DownloadEvent::Requested { url, .. } => {
                            if url.scheme() == "blob" {
                                // In-memory images belong to the registered page that loaded them.
                                webview.url().is_ok_and(|page| {
                                    crate::origin::is_app_url(webview.app_handle(), &page)
                                        && page.origin() == url.origin()
                                })
                            } else {
                                crate::origin::is_app_url(webview.app_handle(), &url)
                            }
                        }
                        tauri::webview::DownloadEvent::Finished { url, success, .. } => {
                            use tauri::Emitter;
                            let _ = webview.emit(
                                "stoa-download-finished",
                                serde_json::json!({ "url": url.as_str(), "success": success }),
                            );
                            true
                        }
                        _ => true,
                    });

                #[cfg(target_os = "windows")]
                let window = window
                    .min_inner_size(500.0, 480.0)
                    .decorations(false)
                    .shadow(true)
                    .initialization_script(crate::diagnostics::browser_script())
                    .on_page_load(|window, payload| {
                        if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                            crate::daemon_picker::dismiss();
                            crate::browser_pane::close_all();
                            window
                                .app_handle()
                                .state::<crate::host_media::HostMediaHandles>()
                                .clear();
                            crate::deep_link::page_load_started(window.app_handle());
                            crate::diagnostics::windows::navigation(crate::origin::is_app_url(
                                window.app_handle(),
                                payload.url(),
                            ));
                        }
                    });

                let window = window.build()?;
                crate::deep_link::mark_window_ready(app.handle());

                #[cfg(windows)]
                if let Err(error) = crate::diagnostics::windows::attach(&window) {
                    crate::diagnostics::windows::record("native_probe_failed", serde_json::json!({}));
                    eprintln!("Windows diagnostic probes unavailable: {error}");
                }

                #[cfg(target_os = "macos")]
                {
                    crate::main_window::macos::install(&window)?;
                    crate::traffic_lights::pin(&window)?;
                }

                // Debug builds keep F12 and the other browser keys, so DevTools stay reachable.
                #[cfg(target_os = "windows")]
                if !cfg!(debug_assertions) {
                    crate::main_window::disable_browser_accelerator_keys(&window);
                }

                crate::main_window::apply_shell_color(
                    &window,
                    window.theme().unwrap_or(tauri::Theme::Light),
                );

                #[cfg(target_os = "windows")]
                let window_chrome = match crate::windows_titlebar::install(&window) {
                    Ok(runtime) => WindowChromeState {
                        environment: RwLock::new(Some(runtime.environment(window.scale_factor()?))),
                        runtime: Some(runtime),
                    },
                    Err(error) => {
                        eprintln!("Windows native caption overlay unavailable: {error}");
                        let _ = window.set_decorations(true);
                        WindowChromeState {
                            environment: RwLock::new(Some(WindowChromeEnvironment {
                                kind: "systemTitlebar",
                                left_inset: 0,
                                right_inset: 0,
                                height: 0,
                            })),
                            runtime: None,
                        }
                    }
                };

                #[cfg(target_os = "macos")]
                let window_chrome = WindowChromeState::default();

                app.manage(window_chrome);

                #[cfg(target_os = "windows")]
                {
                    let app_handle = app.handle().clone();
                    let resized_window = window.clone();
                    window.on_window_event(move |event| {
                        if !matches!(
                            event,
                            tauri::WindowEvent::ScaleFactorChanged { .. }
                                | tauri::WindowEvent::Resized(_)
                        ) {
                            return;
                        }
                        let state = app_handle.state::<WindowChromeState>();
                        let Some(runtime) = state.runtime.as_ref() else {
                            return;
                        };
                        let Ok(scale_factor) = resized_window.scale_factor() else {
                            return;
                        };
                        let _operation = crate::diagnostics::windows::operation(3);
                        let environment = runtime.environment(scale_factor);
                        let mut current = state
                            .environment
                            .write()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if current.as_ref() == Some(&environment) {
                            return;
                        }
                        *current = Some(environment.clone());
                        drop(current);
                        let _ = resized_window.eval(format!(
                            "document.documentElement.style.setProperty('--native-caption-inset-left','{}px');document.documentElement.style.setProperty('--native-caption-inset-right','{}px');document.documentElement.style.setProperty('--native-caption-height','{}px')",
                            environment.left_inset, environment.right_inset, environment.height
                        ));
                    });
                }

                let tracked = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        if matches!(event, tauri::WindowEvent::Resized(_)) {
                            crate::daemon_picker::dismiss();
                        }
                        tracked
                            .state::<crate::window_state::WindowState>()
                            .observe(&tracked);
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        crate::daemon_picker::dismiss();
                        let state = tracked.state::<crate::window_state::WindowState>();
                        state.observe(&tracked);
                        state.save();
                        // macOS keeps the app and its page running, so agent notifications
                        // still arrive; the Dock icon shows the window again. Windows closes
                        // the window and quits.
                        #[cfg(target_os = "macos")]
                        {
                            api.prevent_close();
                            crate::main_window::macos::hide(&tracked);
                        }
                        #[cfg(not(target_os = "macos"))]
                        let _ = api;
                    }
                    tauri::WindowEvent::ThemeChanged(theme) => {
                        crate::main_window::apply_shell_color(&tracked, *theme);
                        #[cfg(target_os = "windows")]
                        if let Some(runtime) = tracked.state::<WindowChromeState>().runtime.as_ref()
                        {
                            runtime.set_theme(*theme);
                        }
                    }
                    _ => {}
                });

                if let Err(error) = crate::window_state::restore(&window, &saved) {
                    eprintln!("Saved window state not restored: {error}");
                }
                window.show()?;
                window.set_focus()?;
                // Full screen needs a visible window, and macOS animates into it like a relaunch
                // of any app that quit in full screen.
                #[cfg(target_os = "macos")]
                if saved.full_screen {
                    window.set_fullscreen(true)?;
                }
                Ok(())
            })
            .manage(crate::daemon_picker::Transfers::default())
            .manage(TerminalStreams::default())
            .manage(crate::control_transport::ControlStreams::default())
            .manage(crate::agent_transport::AgentStreams::default())
            .manage(crate::webview_metrics::WebviewMetricsState::default())
            .manage(crate::app_update::AppUpdates::default())
            .invoke_handler(registered_pages_only(tauri::generate_handler![
                crate::diagnostics::diagnostics_heartbeat,
                native_environment,
                crate::browser_pane::browser_pane,
                external_url_open,
                crate::host_files::platform::host_file_open,
                crate::host_media::host_media_read,
                crate::host_media::host_media_close,
                crate::control_transport::control_open,
                crate::control_transport::control_send,
                crate::control_transport::control_close,
                terminal_open,
                terminal_send,
                terminal_close,
                crate::agent_transport::agent_open,
                crate::agent_transport::agent_send,
                crate::agent_transport::agent_close,
                crate::notifications::notification_permission,
                crate::notifications::notification_show,
                crate::notifications::notification_dismiss,
                crate::deep_link::deep_link_take,
                crate::launcher::servers_list,
                crate::launcher::server_add,
                crate::launcher::server_remove,
                crate::launcher::server_open,
                crate::launcher::launcher_open,
                crate::launcher::invitation_confirmed,
                crate::daemon_picker::daemon_picker_open,
                crate::daemon_picker::daemon_catalog_submit,
                crate::webview_metrics::webview_process_metrics,
                crate::system_activity::system_idle_ms,
                crate::app_update::app_update_check,
                crate::app_update::app_update_install
            ]))
            .build(tauri::generate_context!())
            .expect("error while building Stoa Desktop")
            .run(|app, event| {
                #[cfg(windows)]
                crate::diagnostics::windows::lifecycle(&event);
                match event {
                    tauri::RunEvent::Exit => {
                        crate::browser_pane::close_all();
                        if let Some(state) = app.try_state::<crate::window_state::WindowState>() {
                            if let Some(window) = app.get_webview_window(crate::main_window::LABEL)
                            {
                                state.observe(&window);
                            }
                            state.save();
                        }
                    }
                    // A Dock click shows the window that closing hid.
                    #[cfg(target_os = "macos")]
                    tauri::RunEvent::Reopen { .. } => crate::main_window::show(app),
                    #[cfg(target_os = "macos")]
                    tauri::RunEvent::Opened { urls } => crate::deep_link::handle_urls(app, &urls),
                    _ => {}
                }
            });
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn external_links_require_explicit_app_dispatch() {
            assert_eq!(
                external_url("https://example.com/path", false)
                    .unwrap()
                    .scheme(),
                "https"
            );
            assert_eq!(
                external_url("mailto:someone@example.com", false)
                    .unwrap()
                    .scheme(),
                "mailto"
            );
            assert!(external_url("vscode://file/etc/passwd", true).is_ok());
            for address in [
                "file:///etc/passwd",
                "javascript:alert(1)",
                "smb://server/share",
                "afp://server/share",
                "nfs://server/share",
                "cifs://server/share",
                "intent://example",
                "shell:AppsFolder",
                "data:text/html,x",
                "ms-settings:",
            ] {
                assert!(external_url(address, true).is_err());
            }
            assert!(external_url("vscode://file/etc/passwd", false).is_err());
            assert!(external_url("javascript:alert(1)", false).is_err());
        }

        #[test]
        fn rejects_non_terminal_and_oversized_frames() {
            assert!(validate_stream_frame(&[]).is_err());
            assert!(validate_stream_frame(&vec![0; MAX_STREAM_FRAME + 1]).is_err());
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn main() {
    #[cfg(windows)]
    let (_single_instance_guard, initial_link) = {
        if diagnostics::windows::dispatch_helper() {
            return;
        }
        match deep_link::windows_instance::acquire_or_forward() {
            deep_link::windows_instance::StartupAction::ExitWithoutStarting => return,
            deep_link::windows_instance::StartupAction::Primary {
                guard,
                initial_link,
            } => {
                if let Err(error) = diagnostics::windows::start() {
                    eprintln!("Windows diagnostics startup failed: {error}");
                }
                (guard, initial_link)
            }
        }
    };
    #[cfg(target_os = "macos")]
    let initial_link = None;
    platform::run(initial_link);
}
