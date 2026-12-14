use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, options},
};
use stoa_domain::PaneId;
use stoa_protocol::{TerminalFrame, TerminalFrameKind};
use uuid::Uuid;

use crate::{
    error::DaemonResult,
    runtime::unix_time,
    terminal::{TerminalManager, TerminalRouteTarget},
};

pub const LOOPBACK_PORT: u16 = 57_324;

#[derive(Clone)]
pub struct TicketStore {
    claims: Arc<Mutex<HashMap<String, TicketClaim>>>,
}

#[derive(Clone, Copy)]
struct TicketClaim {
    pane_id: PaneId,
    attachment_id: Uuid,
    expires_at: u64,
}

#[derive(Clone)]
struct LocalState {
    origin: String,
    tickets: TicketStore,
    terminals: Arc<TerminalManager>,
}

impl TicketStore {
    #[must_use]
    pub fn new() -> Self {
        Self {
            claims: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn authorize(
        &self,
        ticket_hash: String,
        pane_id: PaneId,
        attachment_id: Uuid,
        expires_at: u64,
    ) {
        if let Ok(mut claims) = self.claims.lock() {
            claims.retain(|_, claim| claim.expires_at >= unix_time());
            claims.insert(
                ticket_hash,
                TicketClaim {
                    pane_id,
                    attachment_id,
                    expires_at,
                },
            );
        }
    }

    fn consume(&self, ticket: &str, pane_id: PaneId, attachment_id: Uuid) -> bool {
        let hash = stoa_protocol::route_ticket_hash(ticket);
        let Ok(mut claims) = self.claims.lock() else {
            return false;
        };
        let Some(claim) = claims.remove(&hash) else {
            return false;
        };
        claim.expires_at >= unix_time()
            && claim.pane_id == pane_id
            && claim.attachment_id == attachment_id
    }
}

/// How long a fixed loopback port is tried again while something still holds it.
const PORT_RELEASE_WAIT: Duration = Duration::from_secs(3);

/// Binds a loopback port, trying again for a moment while it is in use: a Daemon that was just
/// restarted can start before the one it replaces has let go of its fixed ports, and a port lost
/// at start stays lost until the next start.
pub(crate) async fn bind_loopback(port: u16) -> std::io::Result<tokio::net::TcpListener> {
    let deadline = tokio::time::Instant::now() + PORT_RELEASE_WAIT;
    loop {
        match tokio::net::TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
            .await
        {
            Err(error)
                if error.kind() == std::io::ErrorKind::AddrInUse
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            result => return result,
        }
    }
}

pub async fn start(
    origin: String,
    tickets: TicketStore,
    terminals: Arc<TerminalManager>,
) -> DaemonResult<tokio::task::JoinHandle<()>> {
    let listener = bind_loopback(LOOPBACK_PORT).await?;
    let state = LocalState {
        origin,
        tickets,
        terminals,
    };
    let router = Router::new()
        .route("/healthz", get(health).merge(options(health)))
        .route("/terminal", get(upgrade))
        .with_state(state);
    Ok(tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            tracing::error!(%error, "loopback terminal endpoint stopped");
        }
    }))
}

async fn health(State(state): State<LocalState>, headers: HeaderMap) -> Response {
    if !origin_matches(&headers, &state.origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    if let Ok(origin) = HeaderValue::from_str(&state.origin) {
        response
            .headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    response.headers_mut().insert(
        "access-control-allow-private-network",
        HeaderValue::from_static("true"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, OPTIONS"),
    );
    response
}

async fn upgrade(
    State(state): State<LocalState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !origin_matches(&headers, &state.origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade
        .max_message_size(128 * 1024)
        .max_frame_size(128 * 1024)
        .on_upgrade(move |socket| local_terminal_socket(state, socket))
        .into_response()
}

async fn local_terminal_socket(state: LocalState, mut socket: WebSocket) {
    let Some(Ok(Message::Binary(bytes))) = socket.recv().await else {
        return;
    };
    let Ok(auth) = TerminalFrame::decode(&bytes) else {
        return;
    };
    if auth.kind != TerminalFrameKind::RouteAuth
        || auth.attachment_id.is_nil()
        || !state.tickets.consume(
            std::str::from_utf8(&auth.payload).unwrap_or_default(),
            auth.pane_id,
            auth.attachment_id,
        )
    {
        return;
    }
    let (route_id, mut outbound) =
        state
            .terminals
            .register_wire_route(TerminalRouteTarget::Attachment {
                pane_id: auth.pane_id,
                attachment_id: auth.attachment_id,
            });
    loop {
        tokio::select! {
            message = socket.recv() => {
                let Some(message) = message else { break; };
                match message {
                    Ok(Message::Binary(bytes)) => {
                        let Ok(frame) = TerminalFrame::decode(&bytes) else { break; };
                        if frame.pane_id != auth.pane_id
                            || frame.attachment_id != auth.attachment_id
                            || !matches!(frame.kind, TerminalFrameKind::Attach
                                | TerminalFrameKind::Input
                                | TerminalFrameKind::ResizeClaim
                                | TerminalFrameKind::ResizeUpdate)
                        {
                            break;
                        }
                        if state.terminals.handle_wire(route_id, frame).await.is_err() { break; }
                    }
                    Ok(Message::Ping(data)) => if socket.send(Message::Pong(data)).await.is_err() { break; },
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(Message::Text(_) | Message::Pong(_)) => {}
                }
            }
            frame = outbound.recv() => match frame {
                Some(frame) => match frame.encode() {
                    Ok(bytes) => if socket.send(Message::Binary(bytes.into())).await.is_err() { break; },
                    Err(_) => break,
                },
                None => break,
            }
        }
    }
    state.terminals.unregister_route(route_id);
}

fn origin_matches(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        == Some(expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    impl TicketStore {
        /// Spends `ticket` the way a loopback Terminal attach does.
        pub(crate) fn redeem(&self, ticket: &str, pane_id: PaneId, attachment_id: Uuid) -> bool {
            self.consume(ticket, pane_id, attachment_id)
        }
    }

    #[tokio::test]
    async fn a_port_its_last_holder_lets_go_of_is_bound_and_a_held_one_fails_in_use() {
        let held = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = held.local_addr().unwrap().port();
        let release = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(held);
        });
        let bound = bind_loopback(port).await.unwrap();
        release.await.unwrap();
        // Something that keeps the port is reported once the wait is over.
        let error = bind_loopback(port).await.unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
        drop(bound);
    }

    #[test]
    fn ticket_is_bound_one_time_and_expires() {
        let store = TicketStore::new();
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let token = "one-time-ticket";
        let hash = stoa_protocol::route_ticket_hash(token);
        store.authorize(hash, pane_id, attachment_id, unix_time() + 30);
        assert!(!store.consume(token, PaneId::new(), attachment_id));
        store.authorize(
            stoa_protocol::route_ticket_hash(token),
            pane_id,
            attachment_id,
            unix_time() + 30,
        );
        assert!(store.consume(token, pane_id, attachment_id));
        assert!(!store.consume(token, pane_id, attachment_id));
    }
}
