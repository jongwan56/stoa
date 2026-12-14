//! The control WebSockets: the Web client socket, each Daemon's control and relay sockets, and the
//! browser Terminal socket.
use axum::extract::ws::{Message, WebSocket};
use serde::Deserialize;
use uuid::Uuid;

use crate::error::{AppError, AppResult};

mod client;
mod daemon;
mod daemon_relays;
mod terminal_clients;

pub use client::client_upgrade;
pub use daemon::daemon_upgrade;
pub use daemon_relays::{daemon_agent_upgrade, daemon_terminal_upgrade};
pub use terminal_clients::terminal_clients_upgrade;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRuntimeQuery {
    pub(crate) runtime_id: Uuid,
}

fn parse_text<T: serde::de::DeserializeOwned>(message: Message) -> AppResult<T> {
    let Message::Text(text) = message else {
        return Err(AppError::invalid("expected text message"));
    };
    serde_json::from_str(&text).map_err(|error| AppError::invalid(format!("message: {error}")))
}

async fn send_json<T: serde::Serialize>(socket: &mut WebSocket, value: &T) -> AppResult<()> {
    let text = serde_json::to_string(value)
        .map_err(|error| AppError::internal(format!("serialize websocket message: {error}")))?;
    send_frame(socket, Message::Text(text.into())).await
}

/// Host-global relay frames carry a generation in their opaque value.
pub(crate) fn agent_global_generation(text: &str) -> Option<u32> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if !value["attachmentId"].is_null() {
        return None;
    }
    value["sealed"]
        .as_str()?
        .strip_prefix("e1.")?
        .split_once('.')?
        .0
        .parse()
        .ok()
}

pub(crate) async fn send_frame(socket: &mut WebSocket, frame: Message) -> AppResult<()> {
    tokio::time::timeout(std::time::Duration::from_secs(5), socket.send(frame))
        .await
        .map_err(|_| AppError::Conflict("websocket send timed out".into()))?
        .map_err(|error| AppError::internal(format!("websocket send: {error}")))
}
