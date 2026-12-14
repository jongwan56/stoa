//! A fresh TLS/WebSocket carrier for control sync when WebKit's connection pool stalls.
//! The page cannot choose a destination or read the HttpOnly session credential: the carrier goes
//! to the registered Server the page itself came from, with that Server's session cookie.
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use stoa_protocol::{ClientMessage, SessionCookie};
use tauri::{Manager, State, WebviewWindow, ipc::Channel};
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
};
use uuid::Uuid;

const MAX_CLIENT_BYTES: usize = 16 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

type ActiveStream = Option<(Uuid, mpsc::Sender<String>)>;
#[derive(Default)]
pub struct ControlStreams(Arc<Mutex<ActiveStream>>);

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlEvent {
    Message { text: String },
    Closed,
}

/// The registered Server origin of the main window's page.
fn validate_window(window: &WebviewWindow) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Control bridge origin denied".into());
    }
    let url = window.url().map_err(|_| "Window unavailable")?;
    crate::origin::registered_page(window.app_handle(), &url)
        .map_err(|_| "Control bridge origin denied".into())
}

/// The Server's client socket: `wss` for an `https` origin.
fn endpoint(origin: &str) -> Result<url::Url, String> {
    let mut url = url::Url::parse(origin).map_err(|_| "Invalid control endpoint")?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|_| "Invalid control endpoint")?;
    url.set_path("/ws/client");
    Ok(url)
}

fn upgrade_request(
    origin: &str,
    cookie: &str,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    let mut request = endpoint(origin)?
        .as_str()
        .into_client_request()
        .map_err(|_| "Invalid control endpoint")?;
    request.headers_mut().insert(
        "origin",
        origin.parse().map_err(|_| "Invalid control origin")?,
    );
    request.headers_mut().insert(
        "cookie",
        cookie.parse().map_err(|_| "Invalid session cookie")?,
    );
    Ok(request)
}

fn validate_message(text: &str) -> Result<(), String> {
    if text.len() > MAX_CLIENT_BYTES || serde_json::from_str::<ClientMessage>(text).is_err() {
        return Err("Invalid control message".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn control_open(
    window: WebviewWindow,
    on_event: Channel<ControlEvent>,
    streams: State<'_, ControlStreams>,
) -> Result<String, String> {
    let origin = validate_window(&window)?;
    let origin_url: url::Url = origin.parse().map_err(|_| "Invalid control origin")?;
    // Read only the page's own Server's session cookie; never return it over IPC.
    let name = SessionCookie::of(&origin_url).name();
    let cookie = window
        .cookies_for_url(origin_url)
        .map_err(|_| "Session cookie unavailable")?
        .into_iter()
        .find(|cookie| cookie.name() == name && !cookie.value().is_empty())
        .ok_or("Sign in before opening control sync")?;
    let request = upgrade_request(&origin, &format!("{}={}", cookie.name(), cookie.value()))?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(16 * 1024 * 1024))
        .max_frame_size(Some(16 * 1024 * 1024));
    let (sender, mut receiver) = mpsc::channel::<String>(16);
    let id = Uuid::now_v7();
    // A page reload or a new attempt replaces the previous carrier, including a pending dial.
    *streams.0.lock().await = Some((id, sender));
    let connected = tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(8),
            tokio_tungstenite::connect_async_with_config(request, Some(config), true)) => {
            result.map_err(|_| "Control connection timed out")
                .and_then(|result| result.map_err(|_| "Control connection failed"))
        },
        _ = receiver.recv() => Err("Control connection cancelled"),
    };
    let (socket, _) = match connected {
        Ok(connected) => connected,
        Err(error) => {
            remove_stream(&streams.0, id).await;
            return Err(error.into());
        }
    };
    let active = Arc::clone(&streams.0);
    tokio::spawn(async move {
        run_stream(socket, receiver, |text| {
            on_event.send(ControlEvent::Message { text }).is_ok()
        })
        .await;
        remove_stream(&active, id).await;
        let _ = on_event.send(ControlEvent::Closed);
    });
    Ok(id.to_string())
}

async fn remove_stream(active: &Mutex<ActiveStream>, id: Uuid) {
    let mut active = active.lock().await;
    if active.as_ref().is_some_and(|(current, _)| *current == id) {
        *active = None;
    }
}

async fn run_stream<S>(
    mut socket: tokio_tungstenite::WebSocketStream<S>,
    mut receiver: mpsc::Receiver<String>,
    on_message: impl Fn(String) -> bool,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    // JS sends application heartbeats; abandon a carrier whose page disappeared without cleanup.
    let idle = tokio::time::sleep(Duration::from_secs(45));
    tokio::pin!(idle);
    loop {
        tokio::select! {
            _ = &mut idle => break,
            outgoing = receiver.recv() => {
                let Some(text) = outgoing else { break };
                idle.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(45));
                if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Text(text.into()))).await, Ok(Ok(()))) { break; }
            },
            incoming = socket.next() => match incoming {
                Some(Ok(Message::Text(text))) => if !on_message(text.to_string()) { break; },
                Some(Ok(Message::Ping(bytes))) => {
                    if !matches!(tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Pong(bytes))).await, Ok(Ok(()))) { break; }
                },
                Some(Ok(Message::Pong(_))) => {},
                _ => break,
            }
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
}

#[tauri::command]
pub async fn control_send(
    window: WebviewWindow,
    stream_id: Uuid,
    text: String,
    streams: State<'_, ControlStreams>,
) -> Result<(), String> {
    validate_window(&window)?;
    validate_message(&text)?;
    let active = streams.0.lock().await;
    let (_, sender) = active
        .as_ref()
        .filter(|(id, _)| *id == stream_id)
        .ok_or("Control stream closed")?;
    sender
        .try_send(text)
        .map_err(|_| "Control stream unavailable".into())
}

#[tauri::command]
pub async fn control_close(
    window: WebviewWindow,
    stream_id: Uuid,
    streams: State<'_, ControlStreams>,
) -> Result<(), String> {
    validate_window(&window)?;
    remove_stream(&streams.0, stream_id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_carrier_goes_to_the_page_server_with_its_cookie() {
        let origin = "https://stoa.team.example";
        let request = upgrade_request(origin, "__Host-stoa_session=disposable").unwrap();
        assert_eq!(request.uri(), "wss://stoa.team.example/ws/client");
        assert_eq!(request.headers()["origin"], origin);
        assert_eq!(
            endpoint("http://127.0.0.1:5180").unwrap().as_str(),
            "ws://127.0.0.1:5180/ws/client"
        );
        assert_eq!(
            request.headers()["cookie"],
            "__Host-stoa_session=disposable"
        );
        assert!(upgrade_request(origin, "bad\r\nHeader: injected").is_err());
    }

    #[test]
    fn only_bounded_client_protocol_messages_are_accepted() {
        assert!(validate_message(r#"{"type":"ping","nonce":"test"}"#).is_ok());
        assert!(validate_message(r#"{"type":"welcome","sequence":1}"#).is_err());
        assert!(validate_message(&"x".repeat(MAX_CLIENT_BYTES + 1)).is_err());
    }

    #[tokio::test]
    async fn stale_cleanup_cannot_remove_replacement() {
        let (sender, _) = mpsc::channel(1);
        let current = Uuid::now_v7();
        let active = Mutex::new(Some((current, sender)));
        remove_stream(&active, Uuid::now_v7()).await;
        assert!(active.lock().await.is_some());
        remove_stream(&active, current).await;
        assert!(active.lock().await.is_none());
    }

    #[tokio::test]
    async fn fresh_socket_carries_messages_and_closes_when_page_disposes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap().to_text().unwrap(),
                r#"{"type":"ping","nonce":"test"}"#
            );
            socket
                .send(Message::Text(r#"{"type":"pong","nonce":"test"}"#.into()))
                .await
                .unwrap();
            assert!(matches!(socket.next().await, Some(Ok(Message::Close(_)))));
        });
        let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
            .await
            .unwrap();
        let (sender, receiver) = mpsc::channel(1);
        let (incoming, mut events) = mpsc::unbounded_channel();
        let carrier = tokio::spawn(run_stream(socket, receiver, move |text| {
            incoming.send(text).is_ok()
        }));
        sender
            .send(r#"{"type":"ping","nonce":"test"}"#.into())
            .await
            .unwrap();
        assert_eq!(
            events.recv().await.unwrap(),
            r#"{"type":"pong","nonce":"test"}"#
        );
        drop(sender);
        tokio::time::timeout(Duration::from_secs(3), carrier)
            .await
            .unwrap()
            .unwrap();
        server.await.unwrap();
    }
}
