//! The Server list behind the bundled start page and the hosted Web's Server switcher.
//!
//! Only the start page adds or removes a Server. It and every registered Server's page may list
//! them and move the window to one; a Server's page may also return to the start page's list.

use serde::Serialize;
use tauri::{Manager, State, Url, WebviewWindow};

use crate::origin::{self, ServerEntry, Servers};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerList {
    servers: Vec<ServerEntry>,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedServer {
    origin: String,
    /// The invitation's registration page, when a link was given.
    path: Option<String>,
}

/// The page asking, from the main window only.
fn page(window: &WebviewWindow) -> Result<Url, String> {
    if window.label() != crate::main_window::LABEL {
        return Err("Only the main window may change its Server".into());
    }
    window.url().map_err(|_| "Window unavailable".into())
}

fn start_page_only(window: &WebviewWindow) -> Result<(), String> {
    if origin::is_start_page(&page(window)?) {
        Ok(())
    } else {
        Err("Only the start page may change the Server list".into())
    }
}

/// The start page or a registered Server's page; for a Server, its origin.
fn listing_page(window: &WebviewWindow) -> Result<Option<String>, String> {
    let url = page(window)?;
    if origin::is_start_page(&url) {
        return Ok(None);
    }
    origin::registered_page(window.app_handle(), &url).map(Some)
}

/// An invitation's registration page, the only path a move may open besides the app.
fn invitation_path(path: Option<String>) -> Result<Option<String>, String> {
    match path {
        None => Ok(None),
        Some(path) => {
            let pathname = path
                .split_once('#')
                .map_or(path.as_str(), |(pathname, _)| pathname);
            let valid = origin::is_invitation_path(pathname);
            if valid {
                Ok(Some(path))
            } else {
                Err("Invalid invitation path".into())
            }
        }
    }
}

/// The bundled start page as an absolute URL the window can navigate to.
pub fn bundled(query: &str) -> Result<Url, String> {
    // Windows serves bundled assets over http://tauri.localhost; macOS uses the tauri scheme.
    let base = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    Url::parse(&format!("{base}index.html{query}")).map_err(|error| error.to_string())
}

/// The start page query that opens `origin`, and the invitation `path` there when given.
pub fn server_query(origin: &str, path: Option<&str>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("origin", origin);
    let fragment = path.and_then(|path| {
        let (pathname, fragment) = path
            .split_once('#')
            .map_or((path, None), |(path, hash)| (path, Some(hash)));
        query.append_pair("path", pathname);
        fragment
    });
    let mut address = format!("?{}", query.finish());
    if let Some(fragment) = fragment {
        address.push('#');
        address.push_str(fragment);
    }
    address
}

/// The start page query that opens `origin` directly on `/open?paneId=<pane_id>`.
pub fn server_query_open(origin: &str, pane_id: stoa_domain::PaneId) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("origin", origin);
    query.append_pair("paneId", &pane_id.to_string());
    format!("?{}", query.finish())
}

/// The start page query that opens the Server list with an offered invitation pre-filled.
pub fn server_query_invitation_offer(link: &str) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("invitation", link);
    format!("?{}", query.finish())
}

#[tauri::command]
pub fn servers_list(
    window: WebviewWindow,
    servers: State<'_, Servers>,
) -> Result<ServerList, String> {
    let current = listing_page(&window)?;
    Ok(ServerList {
        servers: servers.entries(current.as_deref()),
    })
}

#[tauri::command]
pub fn server_add(
    window: WebviewWindow,
    servers: State<'_, Servers>,
    input: String,
) -> Result<AddedServer, String> {
    start_page_only(&window)?;
    let (origin, path) = origin::invitation(&input)?;
    servers.add(window.app_handle(), &origin)?;
    Ok(AddedServer { origin, path })
}

#[tauri::command]
pub fn server_remove(
    window: WebviewWindow,
    servers: State<'_, Servers>,
    origin: String,
) -> Result<(), String> {
    start_page_only(&window)?;
    servers.remove(&origin)
}

/// The exact invitation link (origin, path and secret) the person confirmed on the start page and
/// the app then opened, which that page's registration completes without asking again
/// (`invitation_confirmed`). It is kept in memory only and holds for `CONFIRMATION_LIFETIME`.
#[derive(Default)]
pub struct ConfirmedInvitation(std::sync::Mutex<Option<(String, std::time::Instant)>>);

/// How long a confirmation waits for its page: the start page opens it at once.
const CONFIRMATION_LIFETIME: std::time::Duration = std::time::Duration::from_secs(120);

impl ConfirmedInvitation {
    fn confirm(&self, link: Option<String>) {
        *self.0.lock().expect("confirmed invitation") =
            link.map(|link| (link, std::time::Instant::now()));
    }

    /// Whether `link` is the one just confirmed; it answers once.
    fn take(&self, link: &str) -> bool {
        let mut held = self.0.lock().expect("confirmed invitation");
        let confirmed = held.take();
        confirmed.is_some_and(|(confirmed, at)| {
            confirmed == link && at.elapsed() < CONFIRMATION_LIFETIME
        })
    }
}

/// Moves the window to a registered Server through the start page, which waits for it to answer.
/// An invitation with its secret that the start page opens is one the person just confirmed
/// there, after it showed whose devices it joins and on which Server.
#[tauri::command]
pub fn server_open(
    window: WebviewWindow,
    servers: State<'_, Servers>,
    confirmed: State<'_, ConfirmedInvitation>,
    origin: String,
    path: Option<String>,
) -> Result<(), String> {
    let from_start_page = listing_page(&window)?.is_none();
    let path = invitation_path(path)?;
    servers.select(&origin)?;
    confirmed.confirm(
        path.as_deref()
            .filter(|path| from_start_page && path.starts_with("/pair/") && path.contains('#'))
            .map(|path| format!("{origin}{path}")),
    );
    window
        .navigate(bundled(&server_query(&origin, path.as_deref()))?)
        .map_err(|error| error.to_string())
}

/// Whether the person confirmed, on the start page, the invitation this Server page shows. It
/// answers once; a link that reached the page any other way was never confirmed.
#[tauri::command]
pub fn invitation_confirmed(
    window: WebviewWindow,
    confirmed: State<'_, ConfirmedInvitation>,
) -> Result<InvitationConfirmation, String> {
    let url = page(&window)?;
    let origin = origin::registered_page(window.app_handle(), &url)?;
    let link = format!(
        "{origin}{}{}",
        url.path(),
        url.fragment()
            .map(|fragment| format!("#{fragment}"))
            .unwrap_or_default()
    );
    Ok(InvitationConfirmation {
        confirmed: confirmed.take(&link),
    })
}

#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct InvitationConfirmation {
    confirmed: bool,
}

/// Shows the start page's Server list, where a Daemon from another Server is added.
#[tauri::command]
pub fn launcher_open(window: WebviewWindow) -> Result<(), String> {
    let url = page(&window)?;
    origin::registered_page(window.app_handle(), &url)?;
    window
        .navigate(bundled("")?)
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A confirmation holds for the exact link only, once, and not for long.
    #[test]
    fn a_confirmation_holds_for_its_exact_link_once() {
        let confirmed = ConfirmedInvitation::default();
        let link = "https://stoa.team.example/pair/ABCDE-FGHJK#secret";
        confirmed.confirm(Some(link.into()));
        // The same code without, or with another, secret is another link; asking ends it.
        assert!(!confirmed.take("https://stoa.team.example/pair/ABCDE-FGHJK"));
        assert!(!confirmed.take(link));
        confirmed.confirm(Some(link.into()));
        assert!(confirmed.take(link));
        assert!(!confirmed.take(link));
        *confirmed.0.lock().unwrap() = Some((
            link.into(),
            std::time::Instant::now() - CONFIRMATION_LIFETIME,
        ));
        assert!(!confirmed.take(link));
    }

    #[test]
    fn a_move_opens_the_app_or_an_invitation_only() {
        assert_eq!(invitation_path(None), Ok(None));
        assert_eq!(
            invitation_path(Some("/pair/ABCDE-FGHJK".into())),
            Ok(Some("/pair/ABCDE-FGHJK".into()))
        );
        for path in [
            "/settings",
            "/pair/",
            "/pair/../x",
            "//evil.example",
            "/pair/a?b",
        ] {
            assert!(invitation_path(Some(path.into())).is_err(), "{path}");
        }
    }

    #[test]
    fn the_start_page_query_carries_origin_and_path_as_values() {
        assert_eq!(
            server_query("https://stoa.team.example", Some("/pair/ABCDE-FGHJK")),
            "?origin=https%3A%2F%2Fstoa.team.example&path=%2Fpair%2FABCDE-FGHJK"
        );
        assert_eq!(
            server_query("https://stoa.team.example", None),
            "?origin=https%3A%2F%2Fstoa.team.example"
        );
        for pathname in ["/pair/ABCDE-FGHJK", "/install/approve/ABCDE-FGHJK"] {
            let path = format!("{pathname}#a%2Fb?x=1");
            assert_eq!(invitation_path(Some(path.clone())), Ok(Some(path.clone())));
            let page = bundled(&server_query("https://stoa.team.example", Some(&path))).unwrap();
            assert_eq!(page.fragment(), Some("a%2Fb?x=1"));
            assert_eq!(
                page.query_pairs().find(|(key, _)| key == "path").unwrap().1,
                pathname
            );
            let hosted = Url::parse(&format!("https://stoa.team.example{path}")).unwrap();
            assert_eq!(hosted.path(), pathname);
            assert_eq!(hosted.query(), None);
            assert_eq!(hosted.fragment(), page.fragment());
        }
        let page = bundled(&server_query("https://stoa.team.example", None)).unwrap();
        assert!(origin::is_start_page(&page));
        assert_eq!(page.path(), "/index.html");
    }

    #[test]
    fn start_page_queries_encode_pane_open_and_invitation_offer() {
        let pane_id: stoa_domain::PaneId = "019c1234-5678-7abc-8def-0123456789ab".parse().unwrap();
        let open_page = bundled(&server_query_open("https://stoa.team.example", pane_id)).unwrap();
        assert_eq!(
            open_page.query_pairs().collect::<Vec<_>>(),
            vec![
                ("origin".into(), "https://stoa.team.example".into()),
                ("paneId".into(), pane_id.to_string().into()),
            ]
        );

        let invite = "https://stoa.team.example/pair/ABCDE-FGHJK#secretValue";
        let offer_page = bundled(&server_query_invitation_offer(invite)).unwrap();
        assert_eq!(
            offer_page.query_pairs().collect::<Vec<_>>(),
            vec![("invitation".into(), invite.into())]
        );
    }
}
