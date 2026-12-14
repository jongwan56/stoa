//! Restricted native carrier for an owner-authorized loopback Agent websocket.
//! This avoids weakening WebView mixed-content policy or trusting a caller-supplied URL.
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc, time::Duration};
use stoa_domain::{DaemonId, PaneId};
use tauri::{State, Webview, ipc::Channel};
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
};
use uuid::Uuid;

#[derive(Default)]
pub struct AgentStreams {
    senders: Arc<Mutex<HashMap<Uuid, mpsc::Sender<String>>>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRequest {
    daemon_id: DaemonId,
    port: u16,
}
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentEvent {
    Message { text: String },
    Closed,
}

/// The origin the local Daemon expects: its Server's, which must be the asking page's own.
fn validate_target(
    request: &OpenRequest,
    local_daemon: DaemonId,
    server: &str,
    page: &url::Url,
) -> Result<String, String> {
    if request.daemon_id != local_daemon || request.port != stoa_protocol::AGENT_DIRECT_PORT {
        return Err("Agent direct target is not the local Daemon".into());
    }
    if !crate::origin::is_local_daemon_page(page, server) {
        return Err("Local Daemon belongs to a different Server".into());
    }
    Ok(page.origin().ascii_serialization())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRouteHeader {
    #[serde(rename = "type")]
    kind: String,
    pane_id: Option<PaneId>,
    attachment_id: Option<Uuid>,
}

fn validate_message(text: &str) -> Result<(), String> {
    let header: AgentRouteHeader =
        serde_json::from_str(text).map_err(|_| "Invalid Agent route header")?;
    let valid = if header.kind == "authorize" {
        header.pane_id.is_none() && header.attachment_id.is_none()
    } else {
        !header.kind.is_empty() && header.pane_id.is_some() && header.attachment_id.is_some()
    };
    valid
        .then_some(())
        .ok_or_else(|| "Invalid Agent route header".into())
}
#[tauri::command]
pub async fn agent_open(
    webview: Webview,
    request: OpenRequest,
    on_event: Channel<AgentEvent>,
    streams: State<'_, AgentStreams>,
) -> Result<String, String> {
    let local = crate::platform::load_local_daemon()
        .map_err(|_| "Local Daemon configuration is unavailable")?;
    let page = webview.url().map_err(|_| "Window unavailable")?;
    let origin = validate_target(&request, local.daemon_id, &local.server_url, &page)?;
    let mut upgrade = format!("ws://127.0.0.1:{}/agents", stoa_protocol::AGENT_DIRECT_PORT)
        .into_client_request()
        .map_err(|_| "Invalid direct endpoint")?;
    upgrade
        .headers_mut()
        .insert("origin", origin.parse().map_err(|_| "Invalid page origin")?);
    let config = WebSocketConfig::default()
        .max_message_size(None)
        .max_frame_size(None);
    let (mut socket, _) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_tungstenite::connect_async_with_config(upgrade, Some(config), true),
    )
    .await
    .map_err(|_| "Direct Agent connection timed out")?
    .map_err(|_| "Direct Agent connection failed")?;
    let (tx, mut rx) = mpsc::channel::<String>(32);
    let id = Uuid::now_v7();
    {
        let mut senders = streams.senders.lock().await;
        if senders.len() >= 16 {
            return Err("Too many native Agent streams".into());
        }
        senders.insert(id, tx);
    }
    let senders = Arc::clone(&streams.senders);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                message=rx.recv()=>match message {Some(text)=>if !matches!(tokio::time::timeout(Duration::from_secs(3),socket.send(Message::Text(text.into()))).await,Ok(Ok(()))){break;},None=>break},
                incoming=socket.next()=>match incoming {
                    Some(Ok(Message::Text(text)))=>if on_event.send(AgentEvent::Message{text:text.to_string()}).is_err(){break;},
                    Some(Ok(Message::Ping(bytes)))=>if socket.send(Message::Pong(bytes)).await.is_err(){break;},
                    Some(Ok(Message::Pong(_)))=>{},
                    _=>break,
                }
            }
        }
        senders.lock().await.remove(&id);
        let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
        let _ = on_event.send(AgentEvent::Closed);
    });
    Ok(id.to_string())
}
#[tauri::command]
pub async fn agent_send(
    stream_id: Uuid,
    text: String,
    streams: State<'_, AgentStreams>,
) -> Result<(), String> {
    validate_message(&text)?;
    let sender = streams
        .senders
        .lock()
        .await
        .get(&stream_id)
        .cloned()
        .ok_or("Agent stream closed")?;
    sender
        .send(text)
        .await
        .map_err(|_| "Agent stream closed".into())
}
#[tauri::command]
pub async fn agent_close(stream_id: Uuid, streams: State<'_, AgentStreams>) -> Result<(), String> {
    streams.senders.lock().await.remove(&stream_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_target_is_local_same_server_and_fixed_port() {
        let id = DaemonId::new();
        let mut request = OpenRequest {
            daemon_id: id,
            port: stoa_protocol::AGENT_DIRECT_PORT,
        };
        let server = "https://stoa.team.example/";
        let page = url::Url::parse("https://stoa.team.example/open?paneId=1").unwrap();
        assert_eq!(
            validate_target(&request, id, server, &page).as_deref(),
            Ok("https://stoa.team.example")
        );
        assert!(validate_target(&request, DaemonId::new(), server, &page).is_err());
        assert!(validate_target(&request, id, "https://other.example", &page).is_err());
        let other = url::Url::parse("https://central.example/").unwrap();
        assert!(validate_target(&request, id, server, &other).is_err());
        request.port = 80;
        assert!(validate_target(&request, id, server, &page).is_err());
    }
    #[test]
    fn accepts_only_agent_route_headers_and_client_auth() {
        assert!(validate_message(r#"{"type":"authorize","ticket":"test"}"#).is_ok());
        assert!(validate_message(r#"{"type":"authorized","expiresAt":123}"#).is_err());
        assert!(validate_message(r#"{"type":"http","url":"http://127.0.0.1"}"#).is_err());
        assert!(validate_message(&"x".repeat(4 * 1024 * 1024 + 1)).is_err());
        let pane = PaneId::new();
        let attachment = Uuid::now_v7();
        for kind in ["providerAction", "command", "futureAgentMessage"] {
            let message = serde_json::json!({
                "type": kind, "paneId": pane, "attachmentId": attachment,
                "opaque": ["x".repeat(4 * 1024 * 1024 + 1)],
            });
            assert!(validate_message(&message.to_string()).is_ok());
        }
        let missing_attachment = serde_json::json!({"type": "command", "paneId": pane});
        assert!(validate_message(&missing_attachment.to_string()).is_err());
    }
}
