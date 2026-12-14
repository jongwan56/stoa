//! The app-owned chooser is the only WebView that can see the cross-Server Daemon catalog.

use std::{collections::HashMap, sync::Mutex, time::Duration};

use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{launcher, main_window, origin};

pub(crate) const LABEL: &str = "daemon-picker";
const PATH: &str = "/daemon-picker.html";
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HOSTS: usize = 10_000;

#[derive(Clone, Deserialize, Serialize)]
pub struct Daemon {
    id: Uuid,
    name: String,
    status: String,
    #[serde(default)]
    sleeping: bool,
}

type CatalogAnswer = oneshot::Sender<Option<Vec<Daemon>>>;

#[derive(Default)]
pub(crate) struct Transfers {
    current: Mutex<Vec<Daemon>>,
    pending: Mutex<HashMap<String, (String, CatalogAnswer)>>,
}

fn validate(daemons: &[Daemon]) -> Result<(), String> {
    if daemons.len() > MAX_HOSTS
        || daemons.iter().any(|daemon| {
            daemon.name.len() > 512
                || daemon.name.chars().any(char::is_control)
                || !matches!(
                    daemon.status.as_str(),
                    "online" | "offline" | "updateRequired" | "reconnecting"
                )
        })
    {
        return Err("Invalid Host catalog".into());
    }
    Ok(())
}

#[derive(Serialize)]
struct Choice {
    origin: String,
    current: bool,
    #[serde(flatten)]
    daemon: Daemon,
}

#[derive(Serialize)]
pub struct Catalog {
    choices: Vec<Choice>,
    incomplete: bool,
}

fn is_picker_page(url: &Url) -> bool {
    let scheme = if cfg!(windows) { "http" } else { "tauri" };
    let host = if cfg!(windows) {
        "tauri.localhost"
    } else {
        "localhost"
    };
    url.scheme() == scheme && url.host_str() == Some(host) && url.path() == PATH
}

fn picker_main(picker: &WebviewWindow) -> Result<WebviewWindow, String> {
    if picker.label() != LABEL || !picker.url().is_ok_and(|url| is_picker_page(&url)) {
        return Err("Only the native Host chooser can read its catalog".into());
    }
    picker
        .get_webview_window(main_window::LABEL)
        .ok_or_else(|| "Window unavailable".into())
}

fn current_origin(main: &WebviewWindow) -> Result<String, String> {
    let url = main.url().map_err(|_| "Window unavailable")?;
    origin::registered_page(main.app_handle(), &url)
}

#[tauri::command]
pub async fn daemon_picker_open(
    window: WebviewWindow,
    daemon_id: Option<Uuid>,
    daemons: Vec<Daemon>,
    transfers: State<'_, Transfers>,
) -> Result<(), String> {
    if window.label() != main_window::LABEL {
        return Err("Only the main window can open the Host chooser".into());
    }
    current_origin(&window)?;
    validate(&daemons)?;
    *transfers.current.lock().expect("native catalog") = daemons;
    if let Some(picker) = window.get_webview_window(LABEL) {
        return picker.set_focus().map_err(|error| error.to_string());
    }
    let url = format!(
        "{}?current={}",
        &PATH[1..],
        daemon_id.map_or(String::new(), |id| id.to_string())
    );
    WebviewWindowBuilder::new(window.app_handle(), LABEL, WebviewUrl::App(url.into()))
        .parent(&window)
        .map_err(|error| error.to_string())?
        .title(crate::i18n::Phrase::SwitchHost.text())
        .inner_size(360.0, 416.0)
        .center()
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .on_navigation(is_picker_page)
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// An origin's own WebView opens its IndexedDB keys and submits only that origin's catalog.
async fn server_daemons(main: &WebviewWindow, origin: &str) -> Result<Vec<Daemon>, ()> {
    let app = main.app_handle();
    let transfers = app.state::<Transfers>();
    let label = format!("daemon-catalog-{}", Uuid::new_v4());
    let catalog_url = Url::parse(&format!("{origin}/?stoa-native-catalog=1")).map_err(|_| ())?;
    app.add_capability(
        serde_json::json!({
            "identifier": label,
            "webviews": [label],
            "local": false,
            "remote": { "urls": [format!("{origin}/*")] },
            "permissions": ["allow-daemon-catalog-submit"]
        })
        .to_string(),
    )
    .map_err(|_| ())?;
    let (send, receive) = oneshot::channel();
    transfers
        .pending
        .lock()
        .expect("native catalog transfer")
        .insert(label.clone(), (origin.into(), send));
    let expected = catalog_url.clone();
    let created = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(catalog_url))
        .visible(false)
        .skip_taskbar(true)
        .on_navigation(move |page| page == &expected)
        .build();
    let result = match created {
        Ok(window) => {
            let result = tokio::time::timeout(TIMEOUT, receive).await;
            let _ = window.close();
            result.ok().and_then(Result::ok).flatten().ok_or(())
        }
        Err(_) => Err(()),
    };
    transfers
        .pending
        .lock()
        .expect("native catalog transfer")
        .remove(&label);
    result
}

#[tauri::command]
pub fn daemon_catalog_submit(
    window: WebviewWindow,
    transfers: State<'_, Transfers>,
    daemons: Option<Vec<Daemon>>,
) -> Result<(), String> {
    if let Some(entries) = &daemons {
        validate(entries)?;
    }
    let origin = current_origin(&window)?;
    let mut pending = transfers.pending.lock().expect("native catalog transfer");
    if pending
        .get(window.label())
        .is_none_or(|(allowed, _)| *allowed != origin)
    {
        return Err("Invalid Host catalog sender".into());
    }
    let (_, sender) = pending.remove(window.label()).expect("validated sender");
    sender
        .send(daemons)
        .map_err(|_| "Host chooser has closed".into())
}

#[tauri::command]
pub async fn daemon_picker_list(
    window: WebviewWindow,
    servers: State<'_, origin::Servers>,
    transfers: State<'_, Transfers>,
) -> Result<Catalog, String> {
    let main = picker_main(&window)?;
    let current = current_origin(&main)?;
    let current_daemons = transfers.current.lock().expect("native catalog").clone();
    let mut results = stream::iter(servers.entries(Some(&current)))
        .map(|server| {
            let main = &main;
            let current_daemons = &current_daemons;
            async move {
                let daemons = if server.current {
                    current_daemons.clone()
                } else {
                    server_daemons(main, &server.origin).await?
                };
                Ok::<_, ()>(daemons.into_iter().map(move |daemon| Choice {
                    origin: server.origin.clone(),
                    current: server.current,
                    daemon,
                }))
            }
        })
        .buffer_unordered(8);
    let mut catalog = Catalog {
        choices: Vec::new(),
        incomplete: false,
    };
    while let Some(result) = results.next().await {
        match result {
            Ok(choices) => catalog.choices.extend(choices),
            Err(()) => catalog.incomplete = true,
        }
    }
    Ok(catalog)
}

#[tauri::command]
pub fn daemon_picker_select(
    window: WebviewWindow,
    servers: State<'_, origin::Servers>,
    origin: String,
    daemon_id: Uuid,
) -> Result<(), String> {
    let main = picker_main(&window)?;
    let current = current_origin(&main)?;
    if origin == current {
        main.eval(format!("window.dispatchEvent(new CustomEvent('stoa-native-daemon-selection', {{detail: '{daemon_id}'}}))"))
            .map_err(|error| error.to_string())?;
    } else {
        servers.select(&origin)?;
        let query = format!(
            "{}&daemonId={daemon_id}",
            launcher::server_query(&origin, None)
        );
        main.navigate(launcher::bundled(&query)?)
            .map_err(|error| error.to_string())?;
    }
    window.close().map_err(|error| error.to_string())
}
