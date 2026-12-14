//! The Server origins the window may show and the bridge serves.
//!
//! The app keeps the Servers its person added (`servers.json` in the app config directory) and the
//! one it showed last. Each registered origin gets the `server-bridge` capability;
//! what touches this computer's Daemon or files is further limited to the Server that Daemon belongs
//! to. A debug build may show one local Server for QA through `STOA_DESKTOP_ORIGIN`, which accepts
//! only an `http(s)` loopback origin and is then the only Server, kept in memory; release builds
//! never read the variable.

use std::{collections::HashSet, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url};

use crate::i18n::Phrase;

/// Debug builds only: the one Server to show, for example `http://127.0.0.1:5180`.
#[cfg(debug_assertions)]
pub const DEBUG_ORIGIN_ENV: &str = "STOA_DESKTOP_ORIGIN";

const FILE_NAME: &str = "servers.json";
/// More than a person keeps; bounds the file and the capabilities added for it.
const MAX_SERVERS: usize = 32;

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    servers: Vec<String>,
    last: Option<String>,
}

struct Inner {
    stored: Stored,
    /// Origins whose bridge capability this run has added. Capabilities cannot be removed, so a
    /// removed Server keeps one until restart; the app's command handler checks the registered list
    /// again ([`may_invoke`]).
    granted: HashSet<String>,
}

/// The Servers this app keeps.
pub struct Servers {
    /// `None` keeps the list in memory, as a debug override does.
    file: Option<PathBuf>,
    inner: Mutex<Inner>,
}

/// A registered Server and whether the asking page shows it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEntry {
    pub origin: String,
    pub current: bool,
}

impl Servers {
    /// Loads the list, or starts one with the Server this computer's Daemon uses, if any.
    pub fn load(app: &AppHandle) -> Result<Self, String> {
        #[cfg(debug_assertions)]
        if let Some(value) = std::env::var_os(DEBUG_ORIGIN_ENV) {
            let value = value
                .to_str()
                .ok_or_else(|| format!("{DEBUG_ORIGIN_ENV} is not valid UTF-8"))?;
            let origin = debug_origin(value)
                .map_err(|error| format!("{DEBUG_ORIGIN_ENV}={value}: {error}"))?;
            eprintln!("Stoa Desktop debug build: showing only {origin}");
            return Ok(Self::in_memory(Stored {
                servers: vec![origin.clone()],
                last: Some(origin),
            }));
        }
        let directory = app
            .path()
            .app_config_dir()
            .map_err(|error| format!("app config directory: {error}"))?;
        let file = directory.join(FILE_NAME);
        let stored = match std::fs::read(&file) {
            Ok(bytes) => sanitize(serde_json::from_slice(&bytes).unwrap_or_default()),
            Err(_) => seed(
                crate::platform::load_local_daemon()
                    .ok()
                    .map(|config| config.server_url),
            ),
        };
        let servers = Self {
            file: Some(file),
            inner: Mutex::new(Inner {
                stored,
                granted: HashSet::new(),
            }),
        };
        servers.save()?;
        Ok(servers)
    }

    /// Servers kept only in memory, for tests elsewhere in the shell.
    #[cfg(test)]
    pub(crate) fn kept(servers: &[&str]) -> Self {
        Self::in_memory(Stored {
            servers: servers.iter().map(|origin| (*origin).to_owned()).collect(),
            last: None,
        })
    }

    fn in_memory(stored: Stored) -> Self {
        Self {
            file: None,
            inner: Mutex::new(Inner {
                stored,
                granted: HashSet::new(),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn save(&self) -> Result<(), String> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let bytes = serde_json::to_vec_pretty(&self.lock().stored).map_err(|e| e.to_string())?;
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let partial = file.with_extension("json.partial");
        std::fs::write(&partial, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&partial, file).map_err(|e| e.to_string())
    }

    /// The Server the window opens first: the last one shown, if it is still registered.
    pub fn last(&self) -> Option<String> {
        self.lock().stored.last.clone()
    }

    pub fn is_registered(&self, origin: &str) -> bool {
        self.lock().stored.servers.iter().any(|item| item == origin)
    }

    /// Whether `url` is a page of a Server this app keeps.
    pub fn serves(&self, url: &Url) -> bool {
        !is_start_page(url) && page_origin(url).is_some_and(|origin| self.is_registered(&origin))
    }

    pub fn entries(&self, current: Option<&str>) -> Vec<ServerEntry> {
        self.lock()
            .stored
            .servers
            .iter()
            .map(|origin| ServerEntry {
                origin: origin.clone(),
                current: current == Some(origin.as_str()),
            })
            .collect()
    }

    /// Registers a Server and gives its pages the bridge.
    pub fn add(&self, app: &AppHandle, origin: &str) -> Result<(), String> {
        {
            let mut inner = self.lock();
            if !inner.stored.servers.iter().any(|item| item == origin) {
                if inner.stored.servers.len() >= MAX_SERVERS {
                    return Err(Phrase::TooManyServers.text().into());
                }
                inner.stored.servers.push(origin.to_owned());
            }
        }
        self.save()?;
        self.grant(app, origin)
    }

    pub fn remove(&self, origin: &str) -> Result<(), String> {
        {
            let mut inner = self.lock();
            inner.stored.servers.retain(|item| item != origin);
            if inner.stored.last.as_deref() == Some(origin) {
                inner.stored.last = None;
            }
        }
        self.save()
    }

    /// Remembers the Server the window moves to, so the next launch opens it.
    pub fn select(&self, origin: &str) -> Result<(), String> {
        {
            let mut inner = self.lock();
            if !inner.stored.servers.iter().any(|item| item == origin) {
                return Err(Phrase::UnknownServer.text().into());
            }
            inner.stored.last = Some(origin.to_owned());
        }
        self.save()
    }

    /// Gives every registered Server the bridge, once at startup.
    pub fn grant_all(&self, app: &AppHandle) -> Result<(), String> {
        let origins = self.lock().stored.servers.clone();
        for origin in origins {
            self.grant(app, &origin)?;
        }
        Ok(())
    }

    fn grant(&self, app: &AppHandle, origin: &str) -> Result<(), String> {
        let identifier = {
            let mut inner = self.lock();
            if !inner.granted.insert(origin.to_owned()) {
                return Ok(());
            }
            format!("server-{}", inner.granted.len())
        };
        let capability = server_capability(&identifier, origin).map_err(|e| e.to_string())?;
        app.add_capability(capability.to_string())
            .map_err(|error| format!("bridge for {origin}: {error}"))
    }
}

/// The list kept from disk, without anything that is not an origin this build accepts.
fn sanitize(stored: Stored) -> Stored {
    let mut servers = Vec::new();
    for origin in stored.servers {
        if let Ok(origin) = server_origin(&origin)
            && !servers.contains(&origin)
            && servers.len() < MAX_SERVERS
        {
            servers.push(origin);
        }
    }
    let last = stored.last.filter(|last| servers.contains(last));
    Stored { servers, last }
}

/// The first list: this computer's Daemon's Server, if it has one.
fn seed(daemon_server: Option<String>) -> Stored {
    let servers: Vec<String> = daemon_server
        .and_then(|value| server_origin(&value).ok())
        .into_iter()
        .collect();
    let last = servers.first().cloned();
    Stored { servers, last }
}

/// A Server origin to register: `https`, or in a debug build a loopback `http`, with nothing but
/// scheme, host and port.
pub fn server_origin(value: &str) -> Result<String, &'static str> {
    let url = Url::parse(value.trim()).map_err(|_| Phrase::InvalidServerAddress.text())?;
    let secure = url.scheme() == "https";
    #[cfg(debug_assertions)]
    let secure = secure || debug_origin(value.trim()).is_ok();
    if !secure {
        return Err(Phrase::HttpsOnly.text());
    }
    if !url.username().is_empty() || url.password().is_some() || url.host().is_none() {
        return Err(Phrase::InvalidServerAddress.text());
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(Phrase::ServerAddressOnly.text());
    }
    Ok(url.origin().ascii_serialization())
}

fn invitation_code(path: &str) -> Option<(&str, &str)> {
    ["/pair/", "/install/approve/"]
        .into_iter()
        .find_map(|prefix| path.strip_prefix(prefix).map(|code| (prefix, code)))
}

pub(crate) fn is_invitation_path(path: &str) -> bool {
    invitation_code(path).is_some_and(|(_, code)| {
        !code.is_empty()
            && code.len() <= 32
            && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    })
}

/// A Server address or a registration link, including its client-side fragment.
pub fn invitation(value: &str) -> Result<(String, Option<String>), &'static str> {
    let url = Url::parse(value.trim()).map_err(|_| Phrase::EnterInvitation.text())?;
    let path = url.path().trim_end_matches('/');
    let Some(_) = invitation_code(path) else {
        return Ok((server_origin(value)?, None));
    };
    if !is_invitation_path(path) {
        return Err(Phrase::InvalidInvitation.text());
    }
    let origin = server_origin(&url.origin().ascii_serialization())?;
    let mut target = path.to_owned();
    if let Some(fragment) = url.fragment() {
        target.push('#');
        target.push_str(fragment);
    }
    Ok((origin, Some(target)))
}

/// The origin of an `http(s)` page.
pub fn page_origin(url: &Url) -> Option<String> {
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// The host Windows serves the bundled pages from, over `http` or `https`.
pub const WINDOWS_START_PAGE_HOST: &str = "tauri.localhost";

/// Whether `url` is the bundled start page rather than a Server's.
pub fn is_start_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some(WINDOWS_START_PAGE_HOST),
        _ => false,
    }
}

/// Whether `url` belongs to a Server this app keeps.
pub fn is_app_url(app: &AppHandle, url: &Url) -> bool {
    app.try_state::<Servers>()
        .is_some_and(|servers| servers.serves(url))
}

/// Whether a page may use the app's commands: a bundled page, or a page of a Server this app still
/// keeps. A removed Server keeps its `server-bridge` capability until restart, so the command
/// handler asks this before every command (`main.rs`).
pub fn may_invoke(app: &AppHandle, url: &Url) -> bool {
    is_start_page(url) || is_app_url(app, url)
}

/// The registered Server origin of the page asking, or an error for any other page.
pub fn registered_page(app: &AppHandle, url: &Url) -> Result<String, String> {
    if is_app_url(app, url) {
        page_origin(url).ok_or_else(|| "page origin denied".into())
    } else {
        Err("Only a registered Stoa Server may use this".into())
    }
}

/// Whether the page belongs to the Server this computer's Daemon uses, the only one that may reach
/// that Daemon or this computer's files directly.
pub fn is_local_daemon_page(url: &Url, daemon_server: &str) -> bool {
    !is_start_page(url)
        && page_origin(url).is_some_and(|origin| server_origin(daemon_server).ok() == Some(origin))
}

/// `server-bridge` for one origin, so every Server's pages get the same permissions, and never the
/// app's local pages.
fn server_capability(identifier: &str, origin: &str) -> serde_json::Result<serde_json::Value> {
    let mut capability: serde_json::Value =
        serde_json::from_str(include_str!("../server-bridge.json"))?;
    capability["identifier"] = identifier.into();
    capability["description"] = format!("server-bridge for the Server {origin}").into();
    capability["remote"] = serde_json::json!({ "urls": [format!("{origin}/*")] });
    capability["local"] = false.into();
    Ok(capability)
}

/// A debug override must name only an origin: `http` or `https`, a loopback host and an optional
/// port, with no credentials, path, query or fragment.
#[cfg(any(debug_assertions, test))]
fn debug_origin(value: &str) -> Result<String, &'static str> {
    let url = Url::parse(value).map_err(|_| "not a URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http and https origins are allowed");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("credentials are not allowed");
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("give only an origin, without a path, query or fragment");
    }
    let loopback = match url.host() {
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        Some(url::Host::Domain(name)) => name == "localhost",
        None => false,
    };
    if !loopback {
        return Err("only a loopback host is allowed");
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_origin_accepts_http_and_https_loopback_origins() {
        for (value, origin) in [
            ("http://127.0.0.1:5180", "http://127.0.0.1:5180"),
            ("http://127.0.0.1:5180/", "http://127.0.0.1:5180"),
            ("https://127.0.0.1:8443", "https://127.0.0.1:8443"),
            ("http://127.1.2.3:5180", "http://127.1.2.3:5180"),
            ("http://[::1]:5180", "http://[::1]:5180"),
            ("http://localhost:5180", "http://localhost:5180"),
            ("http://LOCALHOST:5180", "http://localhost:5180"),
            ("http://127.0.0.1:80", "http://127.0.0.1"),
        ] {
            assert_eq!(debug_origin(value).as_deref(), Ok(origin), "{value}");
        }
    }

    #[test]
    fn debug_origin_rejects_remote_hosts_other_schemes_and_more_than_an_origin() {
        for value in [
            "",
            "127.0.0.1:5180",
            "https://stoa.example.com",
            "http://192.168.0.10:5180",
            "http://10.0.0.1",
            "http://0.0.0.0:5180",
            "http://localhost.example.com",
            "http://127.0.0.1.nip.io",
            "ws://127.0.0.1:5180",
            "file:///tmp/index.html",
            "javascript:alert(1)",
            "http://user:secret@127.0.0.1:5180",
            "http://127.0.0.1:5180/app",
            "http://127.0.0.1:5180/?debug",
            "http://127.0.0.1:5180/#top",
            " http://127.0.0.1:5180 x",
        ] {
            assert!(debug_origin(value).is_err(), "{value}");
        }
    }

    #[test]
    fn server_origins_are_https_origins_only() {
        assert_eq!(
            server_origin("https://Stoa.Team.Example/").as_deref(),
            Ok("https://stoa.team.example")
        );
        assert_eq!(
            server_origin(" https://stoa.team.example:8443 ").as_deref(),
            Ok("https://stoa.team.example:8443")
        );
        for value in [
            "http://stoa.team.example",
            "stoa.team.example",
            "https://user:secret@stoa.team.example",
            "https://stoa.team.example/app",
            "https://stoa.team.example/?x",
            "file:///tmp",
            "tauri://localhost",
        ] {
            assert!(server_origin(value).is_err(), "{value}");
        }
    }

    #[test]
    fn an_invitation_link_names_its_server_and_pairing_page() {
        for path in ["/pair/ABCDE-FGHJK", "/install/approve/ABCDE-FGHJK"] {
            let url = format!("https://stoa.team.example{path}#a%2Fb?x=1");
            assert_eq!(
                invitation(&url),
                Ok((
                    "https://stoa.team.example".into(),
                    Some(format!("{path}#a%2Fb?x=1")),
                ))
            );
        }
        assert_eq!(
            invitation("https://stoa.team.example/pair/ABCDE-FGHJK"),
            Ok((
                "https://stoa.team.example".into(),
                Some("/pair/ABCDE-FGHJK".into())
            ))
        );
        assert_eq!(
            invitation("https://stoa.team.example"),
            Ok(("https://stoa.team.example".into(), None))
        );
        for value in [
            "ABCDE-FGHJK",
            "http://stoa.team.example/pair/ABCDE-FGHJK",
            "https://stoa.team.example/pair/AB%2F..",
            "https://stoa.team.example/other",
        ] {
            assert!(invitation(value).is_err(), "{value}");
        }
    }

    #[test]
    fn a_first_list_starts_with_this_computers_daemon_server() {
        assert_eq!(seed(None), Stored::default());
        assert_eq!(
            seed(Some("https://stoa.team.example/".into())),
            Stored {
                servers: vec!["https://stoa.team.example".into()],
                last: Some("https://stoa.team.example".into()),
            }
        );
        assert_eq!(seed(Some("not an origin".into())), Stored::default());
    }

    #[test]
    fn a_stored_list_keeps_only_unique_accepted_origins() {
        let stored = sanitize(Stored {
            servers: vec![
                "https://stoa.example.com".into(),
                "https://stoa.example.com".into(),
                "http://evil.example".into(),
                "https://stoa.team.example".into(),
            ],
            last: Some("http://evil.example".into()),
        });
        assert_eq!(
            stored.servers,
            ["https://stoa.example.com", "https://stoa.team.example"]
        );
        assert_eq!(stored.last, None);
    }

    #[test]
    fn server_capability_grants_the_bridge_permissions_to_that_origin_only() {
        let hosted: serde_json::Value =
            serde_json::from_str(include_str!("../server-bridge.json")).unwrap();
        let capability = server_capability("server-1", "https://stoa.team.example").unwrap();
        assert_eq!(capability["identifier"], "server-1");
        assert_eq!(
            capability["remote"],
            serde_json::json!({ "urls": ["https://stoa.team.example/*"] })
        );
        assert_eq!(capability["local"], false);
        assert_eq!(capability["webviews"], hosted["webviews"]);
        assert_eq!(capability["platforms"], hosted["platforms"]);
        assert_eq!(capability["permissions"], hosted["permissions"]);
        let parsed: tauri::utils::acl::capability::CapabilityFile =
            capability.to_string().parse().unwrap();
        let tauri::utils::acl::capability::CapabilityFile::Capability(capability) = parsed else {
            panic!("one capability");
        };
        assert!(!capability.local);
    }

    /// A removed Server's pages are no longer its, though its bridge capability stays until restart.
    #[test]
    fn a_removed_server_no_longer_serves_its_pages() {
        let servers = Servers::in_memory(Stored {
            servers: vec!["https://stoa.team.example".into()],
            last: None,
        });
        let page = Url::parse("https://stoa.team.example/open?paneId=1").unwrap();
        assert!(servers.serves(&page));
        assert!(!servers.serves(&Url::parse("https://stoa.example.com/").unwrap()));
        assert!(!servers.serves(&Url::parse("tauri://localhost/index.html").unwrap()));
        servers.remove("https://stoa.team.example").unwrap();
        assert!(!servers.serves(&page));
    }

    #[test]
    fn pages_are_told_apart_by_origin() {
        let url = |value: &str| Url::parse(value).unwrap();
        assert!(is_start_page(&url("tauri://localhost/index.html?origin=x")));
        assert!(is_start_page(&url("http://tauri.localhost/index.html")));
        assert!(!is_start_page(&url("https://stoa.example.com")));
        assert!(is_local_daemon_page(
            &url("https://stoa.team.example/open?paneId=1"),
            "https://stoa.team.example/"
        ));
        assert!(!is_local_daemon_page(
            &url("https://stoa.example.com/"),
            "https://stoa.team.example"
        ));
        assert!(!is_local_daemon_page(
            &url("https://stoa.team.example.example.com/"),
            "https://stoa.team.example"
        ));
        assert!(!is_local_daemon_page(
            &url("tauri://localhost/index.html"),
            "https://stoa.team.example"
        ));
    }
}
