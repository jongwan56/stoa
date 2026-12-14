//! Links in the distribution's own URL scheme (`appUrlScheme` in the distribution config, `stoa`
//! for the official app; `SCHEME` here) for opening Panes, offering invitations and showing the
//! Server list. Shown here as `stoa://`:
//!
//! - `stoa://open?link=<https-url>` where `<https-url>` is `<origin>/open?paneId=<uuid>` on a
//!   Server already registered in this app. Unknown Servers are never added automatically.
//! - `stoa://invite?link=<https-url>` where `<https-url>` is an invitation link. On a Server this
//!   app keeps, it opens the invitation there, whose page asks the person once. On another Server
//!   the start page asks first, since a link must never add a Server by itself: it names the Server
//!   and what the invitation does, and its Connect adds the Server and completes the invitation.
//! - `stoa://servers` opens the Start Page Server list.
//!
//! Any app on the computer can register the same scheme, so an invitation handed over this way is
//! only as safe as the apps installed here (`docs/security.md#handing-links-to-the-apps`).

use std::sync::Mutex;

use stoa_domain::PaneId;
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};

use crate::{launcher, main_window, origin, origin::Servers};

/// The URL scheme this distribution's app registers.
pub const SCHEME: &str = env!("STOA_APP_URL_SCHEME");

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IncomingLink {
    OpenPane { origin: String, pane_id: PaneId },
    Invite { link: String },
    Servers,
}

/// Tracks whether the main window is built and whether the hosted page on the active Server has
/// registered its `stoa-deep-link` listener, plus any link received before the window is ready.
#[derive(Default)]
pub struct DeepLinkState {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    window_ready: bool,
    ready_origin: Option<String>,
    pending_launch: Option<IncomingLink>,
    pending_open_url: Option<String>,
}

impl DeepLinkState {
    pub fn with_initial(link: Option<IncomingLink>) -> Self {
        Self {
            inner: Mutex::new(Inner {
                window_ready: false,
                ready_origin: None,
                pending_launch: link,
                pending_open_url: None,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Consumes a link that arrived before the main window was built.
    pub fn take_launch_link(&self) -> Option<IncomingLink> {
        self.lock().pending_launch.take()
    }

    /// Atomically transitions to live dispatch once the main window exists and returns any link
    /// that arrived between `take_launch_link` and `window.build()`.
    fn transition_window_ready(&self) -> Option<IncomingLink> {
        let mut inner = self.lock();
        inner.window_ready = true;
        inner.pending_launch.take()
    }

    /// Queues `link` if the main window is not yet ready; returns `Some(link)` when ready for live
    /// dispatch.
    fn queue_until_window_ready(&self, link: IncomingLink) -> Option<IncomingLink> {
        let mut inner = self.lock();
        if inner.window_ready {
            Some(link)
        } else {
            inner.pending_launch = Some(link);
            None
        }
    }

    /// Clears listener readiness when the main window begins navigating to a new page.
    pub fn clear_ready(&self) {
        let mut inner = self.lock();
        inner.ready_origin = None;
        inner.pending_open_url = None;
    }

    /// Marks `origin` as ready to receive `stoa-deep-link` events and returns any buffered same-origin
    /// open URL.
    fn mark_ready(&self, origin: String) -> Option<String> {
        let mut inner = self.lock();
        inner.ready_origin = Some(origin.clone());
        let matches = inner
            .pending_open_url
            .as_deref()
            .and_then(|url| Url::parse(url).ok())
            .and_then(|url| origin::page_origin(&url))
            .is_some_and(|pending_origin| pending_origin == origin);
        if matches {
            inner.pending_open_url.take()
        } else {
            inner.pending_open_url = None;
            None
        }
    }

    fn is_ready_for(&self, origin: &str) -> bool {
        self.lock().ready_origin.as_deref() == Some(origin)
    }
}

/// Parses a single link in `SCHEME` strictly; malformed or unsupported links return `None`.
pub fn parse(raw: &str) -> Option<IncomingLink> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != SCHEME
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    if !matches!(url.path(), "" | "/") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    match host.as_str() {
        "servers" => {
            if url.query().is_some() {
                return None;
            }
            Some(IncomingLink::Servers)
        }
        "invite" => {
            let link = single_query_param(&url, "link")?;
            let parsed = Url::parse(&link).ok()?;
            if !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
            {
                return None;
            }
            let (_, target) = origin::invitation(&link).ok()?;
            // Must be an actual invitation link (/pair/... or /install/approve/...), not a bare origin.
            target?;
            Some(IncomingLink::Invite { link })
        }
        "open" => {
            let link = single_query_param(&url, "link")?;
            let parsed = Url::parse(&link).ok()?;
            if !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.fragment().is_some()
                || parsed.path() != "/open"
            {
                return None;
            }
            let server_origin =
                origin::server_origin(&parsed.origin().ascii_serialization()).ok()?;
            let pane_raw = single_query_param(&parsed, "paneId")?;
            let pane_id = pane_raw.parse::<PaneId>().ok()?;
            Some(IncomingLink::OpenPane {
                origin: server_origin,
                pane_id,
            })
        }
        _ => None,
    }
}

fn single_query_param(url: &Url, name: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for (key, value) in url.query_pairs() {
        if key != name || found.is_some() || value.is_empty() {
            return None;
        }
        found = Some(value.into_owned());
    }
    found
}

pub fn canonical_open_url(origin: &str, pane_id: PaneId) -> String {
    format!("{origin}/open?paneId={pane_id}")
}

/// Returns the Start Page query string to boot the main window directly for `link`, or `None` if
/// the link must be ignored (e.g. an unregistered Server on `stoa://open`).
pub fn initial_start_query(servers: &Servers, link: &IncomingLink) -> Option<String> {
    match link {
        IncomingLink::OpenPane { origin, pane_id } => {
            if !servers.is_registered(origin) {
                return None;
            }
            let _ = servers.select(origin);
            Some(launcher::server_query_open(origin, *pane_id))
        }
        IncomingLink::Invite { link } => Some(invitation_query(servers, link)),
        IncomingLink::Servers => Some(String::new()),
    }
}

/// The start page query for an invitation: straight to its page on a Server this app keeps,
/// otherwise the start page's confirmation.
fn invitation_query(servers: &Servers, link: &str) -> String {
    match origin::invitation(link) {
        Ok((origin, Some(path))) if servers.is_registered(&origin) => {
            let _ = servers.select(&origin);
            launcher::server_query(&origin, Some(&path))
        }
        _ => launcher::server_query_invitation_offer(link),
    }
}

/// Called by `setup()` once the main window is built so any link received during startup is
/// drained atomically without leaving a gap before live dispatch.
pub fn mark_window_ready(app: &AppHandle) {
    let Some(state) = app.try_state::<DeepLinkState>() else {
        return;
    };
    if let Some(link) = state.transition_window_ready() {
        dispatch(app, link);
    }
}

/// Called by the hosted page right after registering its `stoa-deep-link` event listener.
#[tauri::command]
pub fn deep_link_take(
    window: WebviewWindow,
    state: State<'_, DeepLinkState>,
) -> Result<Option<String>, String> {
    let page = window.url().map_err(|_| "Window unavailable")?;
    let origin = origin::registered_page(window.app_handle(), &page)?;
    Ok(state.mark_ready(origin))
}

/// Clears deep-link listener readiness whenever the main window starts a new navigation.
pub fn page_load_started(app: &AppHandle) {
    if let Some(state) = app.try_state::<DeepLinkState>() {
        state.clear_ready();
    }
}

/// Handles URLs delivered by macOS (`RunEvent::Opened`).
#[cfg(target_os = "macos")]
pub fn handle_urls(app: &AppHandle, urls: &[Url]) {
    if let Some(link) = urls.iter().find_map(|url| parse(url.as_str())) {
        dispatch(app, link);
    }
}

/// Dispatches a validated `IncomingLink` to the main window (or queues it until `mark_window_ready`
/// drains it). Unknown Servers on `stoa://open` are never added automatically.
pub fn dispatch(app: &AppHandle, link: IncomingLink) {
    let Some(state) = app.try_state::<DeepLinkState>() else {
        return;
    };
    let Some(link) = state.queue_until_window_ready(link) else {
        return;
    };
    let Some(window) = app.get_webview_window(main_window::LABEL) else {
        return;
    };
    let Some(servers) = app.try_state::<Servers>() else {
        return;
    };
    match link {
        IncomingLink::OpenPane { origin, pane_id } => {
            if !servers.is_registered(&origin) {
                eprintln!("Ignoring {SCHEME}://open for unregistered Server {origin}");
                return;
            }
            main_window::show(app);
            let same_origin_ready = state.is_ready_for(&origin)
                && window.url().is_ok_and(|url| {
                    origin::is_app_url(app, &url)
                        && origin::page_origin(&url).as_deref() == Some(origin.as_str())
                });
            if same_origin_ready {
                let _ = window.emit("stoa-deep-link", canonical_open_url(&origin, pane_id));
            } else {
                let _ = servers.select(&origin);
                if let Ok(target) =
                    launcher::bundled(&launcher::server_query_open(&origin, pane_id))
                {
                    let _ = window.navigate(target);
                }
            }
        }
        IncomingLink::Invite { link } => {
            main_window::show(app);
            if let Ok(target) = launcher::bundled(&invitation_query(&servers, &link)) {
                let _ = window.navigate(target);
            }
        }
        IncomingLink::Servers => {
            main_window::show(app);
            if let Ok(target) = launcher::bundled("") {
                let _ = window.navigate(target);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub mod windows_instance {
    use sha2::{Digest, Sha256};
    use std::{
        ffi::c_void,
        io::Write,
        mem::size_of,
        os::windows::io::AsRawHandle,
        time::{Duration, Instant},
    };
    use tauri::AppHandle;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use windows::{
        Win32::{
            Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GENERIC_ALL, GetLastError, HANDLE},
            Security::{
                ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAce, EqualSid, GetLengthSid,
                GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor,
                PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
                SetSecurityDescriptorDacl, TOKEN_QUERY, TOKEN_USER, TokenSessionId, TokenUser,
            },
            System::{
                Pipes::GetNamedPipeServerProcessId,
                Threading::{
                    CreateMutexW, GetCurrentProcess, OpenProcess, OpenProcessToken,
                    PROCESS_QUERY_LIMITED_INFORMATION,
                },
            },
        },
        core::{BOOL, HSTRING},
    };

    use super::{IncomingLink, SCHEME, dispatch, parse};
    use crate::main_window;

    const APP_ID: &str = env!("STOA_APP_IDENTIFIER");
    const SECURITY_DESCRIPTOR_REVISION: u32 = 1;

    pub struct SingleInstanceGuard(HANDLE);

    // SAFETY: The mutex handle is kept alive for the lifetime of the primary process and closed on drop.
    unsafe impl Send for SingleInstanceGuard {}
    unsafe impl Sync for SingleInstanceGuard {}

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    pub enum StartupAction {
        /// Another instance already owns this session and was notified, or single-instance
        /// ownership could not be established safely; exit cleanly without starting a duplicate.
        ExitWithoutStarting,
        /// This process owns the session mutex; keep the guard alive and apply optional launch link.
        Primary {
            guard: SingleInstanceGuard,
            initial_link: Option<IncomingLink>,
        },
    }

    struct SessionIdentity {
        session_id: u32,
        /// Flat copy of the current user's binary SID (4-byte aligned, no interior pointers).
        sid_words: Vec<u32>,
        sid_tag: String,
    }

    impl SessionIdentity {
        fn current() -> Result<Self, String> {
            unsafe { Self::from_process(GetCurrentProcess()) }
        }

        unsafe fn from_process(process: HANDLE) -> Result<Self, String> {
            unsafe {
                let mut token = HANDLE::default();
                OpenProcessToken(process, TOKEN_QUERY, &mut token)
                    .map_err(|error| format!("OpenProcessToken: {error}"))?;
                struct TokenGuard(HANDLE);
                impl Drop for TokenGuard {
                    fn drop(&mut self) {
                        unsafe {
                            let _ = CloseHandle(self.0);
                        }
                    }
                }
                let _token = TokenGuard(token);

                let mut session_id: u32 = 0;
                let mut session_len: u32 = 0;
                GetTokenInformation(
                    token,
                    TokenSessionId,
                    Some((&mut session_id as *mut u32).cast()),
                    size_of::<u32>() as u32,
                    &mut session_len,
                )
                .map_err(|error| format!("GetTokenInformation(TokenSessionId): {error}"))?;

                let mut user_len: u32 = 0;
                let _ = GetTokenInformation(token, TokenUser, None, 0, &mut user_len);
                if (user_len as usize) < size_of::<TOKEN_USER>() {
                    return Err("GetTokenInformation(TokenUser) size unavailable".into());
                }
                let mut token_user = vec![0usize; (user_len as usize).div_ceil(size_of::<usize>())];
                GetTokenInformation(
                    token,
                    TokenUser,
                    Some(token_user.as_mut_ptr().cast()),
                    user_len,
                    &mut user_len,
                )
                .map_err(|error| format!("GetTokenInformation(TokenUser): {error}"))?;

                let sid = (*token_user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
                let sid_len = GetLengthSid(sid) as usize;
                let sid_bytes = std::slice::from_raw_parts(sid.0.cast::<u8>(), sid_len);
                let mut sid_words = vec![0u32; sid_len.div_ceil(size_of::<u32>())];
                std::ptr::copy_nonoverlapping(
                    sid_bytes.as_ptr(),
                    sid_words.as_mut_ptr().cast::<u8>(),
                    sid_len,
                );
                let digest = Sha256::digest(sid_bytes);
                let mut sid_tag = String::with_capacity(16);
                for byte in &digest[..8] {
                    use std::fmt::Write as _;
                    let _ = write!(&mut sid_tag, "{byte:02x}");
                }
                Ok(Self {
                    session_id,
                    sid_words,
                    sid_tag,
                })
            }
        }

        fn sid(&self) -> PSID {
            PSID(self.sid_words.as_ptr() as *mut c_void)
        }

        fn mutex_name(&self) -> HSTRING {
            HSTRING::from(format!(
                "Local\\{APP_ID}.s{}.{}.single-instance",
                self.session_id, self.sid_tag
            ))
        }

        fn pipe_name(&self) -> String {
            format!(
                r"\\.\pipe\stoa-desktop-deeplink-{APP_ID}-s{}-{}",
                self.session_id, self.sid_tag
            )
        }
    }

    /// Creates a named-pipe server restricted to the current user's SID (plus `reject_remote_clients`).
    fn create_owner_only_pipe(
        identity: &SessionIdentity,
        first_instance: bool,
    ) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path = identity.pipe_name();
        let mut opts = ServerOptions::new();
        opts.reject_remote_clients(true);
        opts.first_pipe_instance(first_instance);

        unsafe {
            let sid = identity.sid();
            let sid_len = GetLengthSid(sid) as usize;
            let acl_bytes =
                size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + sid_len;
            let acl_len = ((acl_bytes + 3) & !3) as u32;
            let mut acl_buf = vec![0u32; (acl_len as usize) / size_of::<u32>()];
            let acl_ptr = acl_buf.as_mut_ptr().cast::<ACL>();
            InitializeAcl(acl_ptr, acl_len, ACL_REVISION)
                .map_err(|error| std::io::Error::other(error.to_string()))?;
            AddAccessAllowedAce(acl_ptr, ACL_REVISION, GENERIC_ALL.0, sid)
                .map_err(|error| std::io::Error::other(error.to_string()))?;

            let mut sd = SECURITY_DESCRIPTOR::default();
            let sd_ptr = PSECURITY_DESCRIPTOR((&mut sd as *mut SECURITY_DESCRIPTOR).cast());
            InitializeSecurityDescriptor(sd_ptr, SECURITY_DESCRIPTOR_REVISION)
                .map_err(|error| std::io::Error::other(error.to_string()))?;
            SetSecurityDescriptorDacl(sd_ptr, true, Some(acl_ptr.cast_const()), false)
                .map_err(|error| std::io::Error::other(error.to_string()))?;

            let mut attrs = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd_ptr.0,
                bInheritHandle: BOOL(0),
            };
            opts.create_with_security_attributes_raw(
                &path,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
            )
        }
    }

    fn first_stoa_arg() -> Option<String> {
        std::env::args()
            .skip(1)
            .find(|arg| arg.trim().starts_with(&format!("{SCHEME}://")))
    }

    /// Ensures only one Desktop instance runs per Windows user session and forwards any `stoa://`
    /// CLI argument from a secondary launch to the running instance. Never starts an unguarded
    /// second primary instance.
    pub fn acquire_or_forward() -> StartupAction {
        let raw_arg = first_stoa_arg();
        let identity = match SessionIdentity::current() {
            Ok(identity) => identity,
            Err(error) => {
                eprintln!("Windows single-instance identity unavailable: {error}");
                return StartupAction::ExitWithoutStarting;
            }
        };
        let mutex_name = identity.mutex_name();
        let pipe_path = identity.pipe_name();

        for _ in 0..3 {
            let handle = match unsafe { CreateMutexW(None, false, &mutex_name) } {
                Ok(handle) => handle,
                Err(error) => {
                    eprintln!("Windows single-instance mutex failed: {error}");
                    let _ =
                        forward_to_primary(&identity, &pipe_path, raw_arg.as_deref().unwrap_or(""));
                    return StartupAction::ExitWithoutStarting;
                }
            };
            let already_running = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
            if !already_running {
                return StartupAction::Primary {
                    guard: SingleInstanceGuard(handle),
                    initial_link: raw_arg.as_deref().and_then(parse),
                };
            }
            unsafe {
                let _ = CloseHandle(handle);
            }
            if forward_to_primary(&identity, &pipe_path, raw_arg.as_deref().unwrap_or("")) {
                return StartupAction::ExitWithoutStarting;
            }
            // The previous primary may have been exiting; loop to re-attempt mutex ownership
            // instead of launching an unguarded duplicate.
            std::thread::sleep(Duration::from_millis(100));
        }

        eprintln!("Could not forward to running Stoa Desktop or acquire single-instance mutex");
        StartupAction::ExitWithoutStarting
    }

    /// Verifies that the server process owning the opened pipe handle runs in the same Windows
    /// login session and under the same user SID before writing any `stoa://` payload.
    fn verify_pipe_peer(file: &std::fs::File, expected: &SessionIdentity) -> bool {
        struct ProcessGuard(HANDLE);
        impl Drop for ProcessGuard {
            fn drop(&mut self) {
                if !self.0.is_invalid() {
                    unsafe {
                        let _ = CloseHandle(self.0);
                    }
                }
            }
        }
        unsafe {
            let mut server_pid: u32 = 0;
            if GetNamedPipeServerProcessId(HANDLE(file.as_raw_handle()), &mut server_pid).is_err() {
                return false;
            }
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, server_pid)
            else {
                return false;
            };
            let _guard = ProcessGuard(process);
            let Ok(peer) = SessionIdentity::from_process(process) else {
                return false;
            };
            peer.session_id == expected.session_id && EqualSid(peer.sid(), expected.sid()).is_ok()
        }
    }

    fn forward_to_primary(identity: &SessionIdentity, path: &str, payload: &str) -> bool {
        let deadline = Instant::now() + Duration::from_secs(3);
        let line = format!("{}\n", payload.replace(['\r', '\n'], ""));
        while Instant::now() < deadline {
            if let Ok(mut file) = std::fs::OpenOptions::new().write(true).open(path) {
                if !verify_pipe_peer(&file, identity) {
                    eprintln!("Refusing to forward {SCHEME}:// link to unverified pipe owner");
                    return false;
                }
                return file.write_all(line.as_bytes()).is_ok() && file.flush().is_ok();
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        false
    }

    /// Listens on the session- and user-scoped owner-only named pipe for forwarded `stoa://` links.
    pub fn spawn_listener(app: AppHandle) {
        let Ok(identity) = SessionIdentity::current() else {
            eprintln!("Windows deep-link pipe listener skipped: session identity unavailable");
            return;
        };
        tauri::async_runtime::spawn(async move {
            let mut first = true;
            loop {
                let Ok(server) = create_owner_only_pipe(&identity, first) else {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    continue;
                };
                // Only clear `first_pipe_instance` after the initial instance has actually bound.
                first = false;
                if server.connect().await.is_err() {
                    continue;
                }
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let mut reader = BufReader::new(server);
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.is_ok() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            main_window::show(&app_handle);
                        } else if let Some(link) = parse(trimmed) {
                            dispatch(&app_handle, link);
                        }
                    }
                });
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_PANE: &str = "019c1234-5678-7abc-8def-0123456789ab";

    #[test]
    fn parses_open_pane_links_strictly() {
        let target = format!("https://Stoa.Team.Example:443/open?paneId={VALID_PANE}");
        let encoded = url::form_urlencoded::byte_serialize(target.as_bytes()).collect::<String>();
        let parsed = parse(&format!("{SCHEME}://open?link={encoded}")).unwrap();
        assert_eq!(
            parsed,
            IncomingLink::OpenPane {
                origin: "https://stoa.team.example".into(),
                pane_id: VALID_PANE.parse().unwrap(),
            }
        );

        let with_port = format!("https://stoa.team.example:8443/open?paneId={VALID_PANE}");
        let encoded_port =
            url::form_urlencoded::byte_serialize(with_port.as_bytes()).collect::<String>();
        assert_eq!(
            parse(&format!("{SCHEME}://open?link={encoded_port}")),
            Some(IncomingLink::OpenPane {
                origin: "https://stoa.team.example:8443".into(),
                pane_id: VALID_PANE.parse().unwrap(),
            })
        );
    }

    #[test]
    fn rejects_malformed_or_unsafe_open_links() {
        let bad_targets = [
            format!("http://stoa.team.example/open?paneId={VALID_PANE}"),
            format!("https://user:pass@stoa.team.example/open?paneId={VALID_PANE}"),
            format!("https://stoa.team.example/other?paneId={VALID_PANE}"),
            "https://stoa.team.example/open?paneId=not-a-uuid".to_string(),
            format!("https://stoa.team.example/open?paneId={VALID_PANE}&extra=1"),
            format!("https://stoa.team.example/open?paneId={VALID_PANE}#frag"),
            "https://stoa.team.example/open".to_string(),
            "javascript:alert(1)".to_string(),
        ];
        for target in bad_targets {
            let encoded =
                url::form_urlencoded::byte_serialize(target.as_bytes()).collect::<String>();
            assert_eq!(
                parse(&format!("{SCHEME}://open?link={encoded}")),
                None,
                "should reject target {target}"
            );
        }
        assert_eq!(parse(&format!("{SCHEME}://open")), None);
        assert_eq!(
            parse(&format!(
                "{SCHEME}://open/extra?link=https%3A%2F%2Fstoa.team.example%2Fopen%3FpaneId%3D{VALID_PANE}"
            )),
            None
        );
        assert_eq!(
            parse(&format!(
                "{SCHEME}://open?link=https%3A%2F%2Fstoa.team.example%2Fopen%3FpaneId%3D{VALID_PANE}&foo=bar"
            )),
            None
        );
        assert_eq!(parse("https://stoa.team.example/open"), None);
    }

    #[test]
    fn parses_invite_and_servers_links() {
        let invite = "https://stoa.team.example/pair/ABCDE-FGHJK#secretValue";
        let encoded = url::form_urlencoded::byte_serialize(invite.as_bytes()).collect::<String>();
        assert_eq!(
            parse(&format!("{SCHEME}://invite?link={encoded}")),
            Some(IncomingLink::Invite {
                link: invite.into(),
            })
        );
        let approve = "https://stoa.team.example/install/approve/ABCDE-FGHJK#proof";
        let encoded_approve =
            url::form_urlencoded::byte_serialize(approve.as_bytes()).collect::<String>();
        assert_eq!(
            parse(&format!("{SCHEME}://invite?link={encoded_approve}")),
            Some(IncomingLink::Invite {
                link: approve.into(),
            })
        );
        // Bare origin without invitation path is rejected.
        let bare =
            url::form_urlencoded::byte_serialize(b"https://stoa.team.example").collect::<String>();
        assert_eq!(parse(&format!("{SCHEME}://invite?link={bare}")), None);
        assert_eq!(parse(&format!("{SCHEME}://invite")), None);

        assert_eq!(
            parse(&format!("{SCHEME}://servers")),
            Some(IncomingLink::Servers)
        );
        assert_eq!(
            parse(&format!("{SCHEME}://servers/")),
            Some(IncomingLink::Servers)
        );
        assert_eq!(parse(&format!("{SCHEME}://servers?x=1")), None);
        assert_eq!(parse(&format!("{SCHEME}://unknown")), None);
        // Another distribution's scheme is another app's.
        assert_eq!(parse("another-stoa://servers"), None);
    }

    /// A browser's invitation for a kept Server opens its page, which asks once; for another
    /// Server the start page asks first, since a link never adds a Server by itself.
    #[test]
    fn an_invitation_opens_a_kept_server_directly_and_asks_first_elsewhere() {
        let servers = Servers::kept(&["https://stoa.team.example"]);
        let kept = "https://stoa.team.example/pair/ABCDE-FGHJK#secretValue";
        assert_eq!(
            invitation_query(&servers, kept),
            launcher::server_query(
                "https://stoa.team.example",
                Some("/pair/ABCDE-FGHJK#secretValue")
            )
        );
        let other = "https://other.example/pair/ABCDE-FGHJK#secretValue";
        assert_eq!(
            invitation_query(&servers, other),
            launcher::server_query_invitation_offer(other)
        );
        assert!(!servers.is_registered("https://other.example"));
    }

    #[test]
    fn startup_queue_drains_links_arriving_before_window_ready() {
        let state = DeepLinkState::with_initial(Some(IncomingLink::Servers));
        assert_eq!(state.take_launch_link(), Some(IncomingLink::Servers));
        // A link arriving between `take_launch_link` and `window.build()` is queued, not lost.
        let mid_startup = IncomingLink::OpenPane {
            origin: "https://stoa.team.example".into(),
            pane_id: VALID_PANE.parse().unwrap(),
        };
        assert_eq!(state.queue_until_window_ready(mid_startup.clone()), None);
        // Transitioning to ready atomically drains the mid-startup link.
        assert_eq!(state.transition_window_ready(), Some(mid_startup.clone()));
        // Subsequent links dispatch live immediately.
        assert_eq!(
            state.queue_until_window_ready(mid_startup.clone()),
            Some(mid_startup)
        );
    }
}
