//! The app-owned chooser is the only WebView that can see the cross-Server Daemon catalog.

use std::{cell::RefCell, collections::HashMap, sync::Mutex, time::Duration};

use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, Url, WebviewUrl, WebviewWindow};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::{launcher, main_window, origin};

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
    selected: bool,
    #[serde(skip)]
    id: Uuid,
    name: String,
    status: String,
}

#[derive(Serialize)]
struct Catalog {
    choices: Vec<Choice>,
    incomplete: bool,
}

#[derive(Deserialize, Serialize)]
pub struct Anchor {
    left: f64,
    top: f64,
    dark: bool,
    language: String,
}

struct Overlay {
    id: Uuid,
    view: wry::WebView,
    events: mpsc::UnboundedSender<Event>,
}

enum Event {
    Message(String),
    Loaded(Catalog),
    Failed(String),
}

thread_local! {
    static PICKER: RefCell<Option<Overlay>> = const { RefCell::new(None) };
}

pub fn is_open() -> bool {
    PICKER.with_borrow(Option::is_some)
}

pub fn dismiss() {
    PICKER.with_borrow(|slot| {
        if let Some(overlay) = slot {
            let _ = overlay.events.send(Event::Message("close".into()));
        }
    });
}

fn current_origin(main: &WebviewWindow) -> Result<String, String> {
    let url = main.url().map_err(|_| "Window unavailable")?;
    origin::registered_page(main.app_handle(), &url)
}

#[cfg(windows)]
const PAGE: &str = "http://stoa-picker.localhost/index.html";
#[cfg(target_os = "macos")]
const PAGE: &str = "stoa-picker://localhost/index.html";

fn create_overlay(
    main: &WebviewWindow,
    id: Uuid,
    events: mpsc::UnboundedSender<Event>,
) -> Result<(), String> {
    if is_open() {
        return Err("Host chooser already open".into());
    }
    let size = main.inner_size().map_err(|error| error.to_string())?;
    let messages = events.clone();
    #[cfg(windows)]
    let mut context = wry::WebContext::new(Some(
        main.app_handle()
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join("HostPicker"),
    ));
    #[cfg(windows)]
    let builder = {
        use wry::WebViewBuilderExtWindows;
        wry::WebViewBuilder::new_with_web_context(&mut context).with_default_context_menus(false)
    };
    #[cfg(target_os = "macos")]
    let builder = wry::WebViewBuilder::new();
    let view = builder
        .with_incognito(true)
        .with_transparent(true)
        .with_bounds(wry::Rect {
            position: wry::dpi::PhysicalPosition::new(0, 0).into(),
            size: size.into(),
        })
        .with_custom_protocol("stoa-picker".into(), |_, _| {
            wry::http::Response::builder()
                .header("content-type", "text/html; charset=utf-8")
                .body(std::borrow::Cow::Borrowed(
                    include_bytes!("../../start/daemon-picker.html").as_slice(),
                ))
                .expect("static picker page")
        })
        .with_navigation_handler(|url| url == PAGE)
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            if request.uri() == PAGE {
                let _ = messages.send(Event::Message(request.into_body()));
            }
        })
        .with_url(PAGE)
        .build_as_child(main)
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    {
        use objc2::rc::Retained;
        use wry::WebViewExtMacOS;
        unsafe extern "C" {
            fn stoa_webview_clear_background(webview: *mut std::ffi::c_void);
        }
        // SAFETY: the app's main thread owns the live WKWebView.
        unsafe {
            stoa_webview_clear_background(Retained::as_ptr(&view.webview()).cast_mut().cast())
        };
    }
    view.focus().map_err(|error| error.to_string())?;
    PICKER.with(|slot| slot.replace(Some(Overlay { id, view, events })));
    Ok(())
}

fn render(main: &WebviewWindow, id: Uuid, script: String) -> Result<(), String> {
    main.run_on_main_thread(move || {
        PICKER.with_borrow(|slot| {
            if let Some(overlay) = slot.as_ref().filter(|overlay| overlay.id == id)
                && let Err(error) = overlay.view.evaluate_script(&script)
            {
                let _ = overlay.events.send(Event::Failed(error.to_string()));
            }
        });
    })
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn daemon_picker_open(
    window: WebviewWindow,
    daemon_id: Option<Uuid>,
    daemons: Vec<Daemon>,
    anchor: Option<Anchor>,
) -> Result<(), String> {
    if window.label() != main_window::LABEL {
        return Err("Only the main window can open the Host chooser".into());
    }
    let current = current_origin(&window)?;
    validate(&daemons)?;
    let id = Uuid::new_v4();
    let (send, mut receive) = mpsc::unbounded_channel();
    let owner = window.clone();
    let events = send.clone();
    window
        .run_on_main_thread(move || {
            if let Err(error) = create_overlay(&owner, id, events.clone()) {
                let _ = events.send(Event::Failed(error));
            }
        })
        .map_err(|error| error.to_string())?;

    let result = async {
        let mut choices = Vec::new();
        let mut initializing = true;
        loop {
            let event = if initializing {
                tokio::time::timeout(TIMEOUT, receive.recv())
                    .await
                    .map_err(|_| "Host chooser did not load")?
            } else {
                receive.recv().await
            };
            match event {
                Some(Event::Message(message)) if message == "close" => return Ok(None),
                Some(Event::Message(message)) if message == "load" => {
                    if initializing {
                        initializing = false;
                        let data =
                            serde_json::to_string(&anchor).map_err(|error| error.to_string())?;
                        render(&window, id, format!("showPicker({data})"))?;
                    }
                    choices.clear();
                    let loaded = send.clone();
                    let main = window.clone();
                    let origin = current.clone();
                    let entries = daemons.clone();
                    // Finish and dispose hidden WebViews even if the user closes the menu early.
                    tauri::async_runtime::spawn(async move {
                        let catalog = catalog(&main, &origin, daemon_id, entries).await;
                        let _ = loaded.send(Event::Loaded(catalog));
                    });
                }
                Some(Event::Loaded(catalog)) => {
                    let data =
                        serde_json::to_string(&catalog).map_err(|error| error.to_string())?;
                    render(&window, id, format!("showHosts({data})"))?;
                    choices = catalog.choices;
                }
                Some(Event::Message(message)) => {
                    let index = message
                        .parse::<usize>()
                        .map_err(|_| "Invalid Host choice")?;
                    let choice = choices.get(index).ok_or("Invalid Host choice")?;
                    return Ok(Some((choice.origin.clone(), choice.id)));
                }
                Some(Event::Failed(error)) => return Err(error),
                None => return Err("Host chooser closed".into()),
            }
        }
    }
    .await;
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            if PICKER.with_borrow(|slot| slot.as_ref().is_some_and(|overlay| overlay.id == id)) {
                drop(PICKER.with(RefCell::take));
                let _ = owner.as_ref().set_focus();
            }
        })
        .map_err(|error| error.to_string())?;
    if let Some((origin, daemon_id)) = result? {
        select(&window, &current, origin, daemon_id)?;
    }
    Ok(())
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
    let created = main_window::builder(app, &label, WebviewUrl::External(catalog_url))
        .visible(false)
        .focused(false)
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

async fn catalog(
    main: &WebviewWindow,
    current: &str,
    daemon_id: Option<Uuid>,
    current_daemons: Vec<Daemon>,
) -> Catalog {
    let servers = main.state::<origin::Servers>();
    let mut results = stream::iter(servers.entries(Some(current)))
        .map(|server| {
            let current_daemons = &current_daemons;
            async move {
                let daemons = if server.current {
                    current_daemons.clone()
                } else {
                    server_daemons(main, &server.origin).await?
                };
                Ok::<_, ()>(daemons.into_iter().map(move |daemon| Choice {
                    origin: server.origin.clone(),
                    selected: server.current && Some(daemon.id) == daemon_id,
                    id: daemon.id,
                    name: daemon.name,
                    status: if daemon.sleeping {
                        "sleeping".into()
                    } else {
                        daemon.status
                    },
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
    catalog
}

fn select(
    main: &WebviewWindow,
    current: &str,
    origin: String,
    daemon_id: Uuid,
) -> Result<(), String> {
    if current_origin(main)? != current {
        return Err("Host chooser expired".into());
    }
    let servers = main.state::<origin::Servers>();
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
    Ok(())
}
