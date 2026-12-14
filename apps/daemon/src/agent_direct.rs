//! Owner-authorized, leased Agent transport on loopback only.
use crate::agent_queue::AgentQueue;
use crate::{agent::AgentManager, error::DaemonResult, runtime::unix_time};
use axum::{
    Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use stoa_protocol::{AGENT_DIRECT_LEASE_SECONDS, AgentDirectAuth, AgentRelayMessage};

pub const PORT: u16 = stoa_protocol::AGENT_DIRECT_PORT;
#[derive(Default)]
struct Claims {
    generation: u64,
    online: bool,
    tickets: HashMap<String, (u64, String)>,
}
#[derive(Clone)]
pub struct Tickets(Arc<Mutex<Claims>>, Arc<tokio::sync::watch::Sender<u64>>);
impl Default for Tickets {
    fn default() -> Self {
        Self(Arc::default(), Arc::new(tokio::sync::watch::Sender::new(0)))
    }
}
impl Tickets {
    /// Changes when a revocation ends every accepted lease.
    fn revocations(&self) -> tokio::sync::watch::Receiver<u64> {
        self.1.subscribe()
    }
    pub fn online(&self, online: bool) {
        let mut claims = self.0.lock().expect("Agent ticket lock");
        if !online {
            // A transport outage stops new grants, but does not revoke an accepted lease.
            claims.tickets.clear();
        }
        claims.online = online;
    }
    pub fn revoke(&self) {
        let mut claims = self.0.lock().expect("Agent ticket lock");
        claims.online = false;
        claims.generation = claims.generation.wrapping_add(1);
        claims.tickets.clear();
        self.1.send_replace(claims.generation);
    }
    pub fn authorize(&self, hash: String, expires: u64, origin: String) -> bool {
        let mut claims = self.0.lock().expect("Agent ticket lock");
        let now = unix_time();
        claims.tickets.retain(|_, (e, _)| *e > now);
        if !claims.online
            || expires <= now
            || expires > now + AGENT_DIRECT_LEASE_SECONDS + 5
            || hash.len() != 43
            || claims.tickets.len() >= 256
        {
            return false;
        }
        claims.tickets.insert(hash, (expires, origin));
        true
    }
    fn consume(&self, ticket: &str, origin: &str) -> Option<(u64, u64)> {
        if ticket.len() > 128 {
            return None;
        }
        let hash = stoa_protocol::route_ticket_hash(ticket);
        let mut claims = self.0.lock().ok()?;
        let (expires, expected_origin) = claims.tickets.remove(&hash)?;
        (claims.online && expires > unix_time() && expected_origin == origin)
            .then_some((claims.generation, expires))
    }
    fn allows_origin(&self, origin: &str) -> bool {
        self.0.lock().is_ok_and(|c| {
            c.online
                && c.tickets
                    .values()
                    .any(|(expires, expected)| *expires > unix_time() && expected == origin)
        })
    }
    fn valid(&self, generation: u64, expires: u64) -> bool {
        self.0
            .lock()
            .is_ok_and(|c| c.generation == generation && expires > unix_time())
    }
}
#[derive(Clone)]
struct Local {
    tickets: Tickets,
    agents: Arc<AgentManager>,
}

pub async fn start(
    tickets: Tickets,
    agents: Arc<AgentManager>,
    port: u16,
) -> DaemonResult<(u16, tokio::task::JoinHandle<()>)> {
    let listener = crate::direct::bind_loopback(port).await?;
    let port = listener.local_addr()?.port();
    let router = Router::new()
        .route("/agents", get(upgrade))
        .with_state(Local { tickets, agents });
    let task = tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            tracing::warn!(%error,"Agent loopback endpoint stopped");
        }
    });
    Ok((port, task))
}
async fn upgrade(State(state): State<Local>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if !state.tickets.allows_origin(origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let origin = origin.to_owned();
    ws.max_message_size(usize::MAX)
        .max_frame_size(usize::MAX)
        .on_upgrade(move |socket| serve(state, socket, origin))
        .into_response()
}
async fn send(socket: &mut WebSocket, message: &impl serde::Serialize) -> bool {
    let Ok(text) = serde_json::to_string(message) else {
        return false;
    };
    matches!(
        tokio::time::timeout(
            Duration::from_secs(3),
            socket.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}
async fn authorize(
    state: &Local,
    socket: &mut WebSocket,
    text: &str,
    origin: &str,
) -> Option<(u64, u64)> {
    let AgentDirectAuth::Authorize { ticket } = serde_json::from_str(text).ok()? else {
        return None;
    };
    let (generation, expires) = state.tickets.consume(&ticket, origin)?;
    send(
        socket,
        &AgentDirectAuth::Authorized {
            expires_at: expires,
        },
    )
    .await
    .then_some((generation, expires))
}
async fn serve(state: Local, mut socket: WebSocket, origin: String) {
    let Ok(Some(Ok(Message::Text(text)))) =
        tokio::time::timeout(Duration::from_secs(3), socket.recv()).await
    else {
        return;
    };
    // Subscribed before the lease is granted, so a revocation during the grant still ends it.
    let mut revocations = state.tickets.revocations();
    let Some((generation, mut expires)) = authorize(&state, &mut socket, &text, &origin).await
    else {
        return;
    };
    let mut events = state.agents.subscribe();
    use crate::agent_sealed::{AgentSealedRoute, Incoming};
    let mut route = AgentSealedRoute::default();
    let (tx, commands) = AgentQueue::new(state.agents.clone(), "loopback");
    let worker = tokio::spawn(commands);
    // A lease ends at its expiry or when the tickets are revoked, never on a periodic check.
    let lease_end = |expires: u64| {
        tokio::time::Instant::now() + Duration::from_secs(expires.saturating_sub(unix_time()))
    };
    let lease = tokio::time::sleep_until(lease_end(expires));
    tokio::pin!(lease);
    loop {
        tokio::select! {
            incoming=socket.recv()=>{
                if !state.tickets.valid(generation,expires) {break;}
                match incoming {
                    Some(Ok(Message::Text(text)))=>{
                        if let Ok(AgentDirectAuth::Authorize{..})=serde_json::from_str::<AgentDirectAuth>(&text) {
                            let Some((renewed,next))=authorize(&state,&mut socket,&text,&origin).await else {break;};
                            if renewed!=generation {break;}
                            expires=next;
                            lease.as_mut().reset(lease_end(expires));
                            continue;
                        }
                        match route.receive(&text, &state.agents, false).await {
                            Ok(Incoming::Reply(text)) => {
                                let Ok(header) = serde_json::from_str::<stoa_protocol::AgentDaemonHeader>(&text) else { break; };
                                let Some(attachment_id) = header.attachment_id else { break; };
                                if !send(&mut socket, &AgentRelayMessage::Event {
                                    pane_id: header.pane_id, attachment_id, text,
                                }).await { break; }
                            }
                            Ok(Incoming::Command(command, _, language)) => {
                                let attach = matches!(command, stoa_protocol::AgentClientMessage::Attach { .. })
                                    .then(|| (command.pane_id(), command.attachment_id()));
                                if tx.submit(command, language).is_err() {
                                    if let Some(address) = attach { route.attach_refused(address); }
                                    break;
                                }
                            }
                            Ok(Incoming::Close((pane_id, attachment_id), detach, text)) => {
                                if let Some(detach) = detach
                                    && tx.submit(detach, None).is_err() { break; }
                                if let Some(text) = text
                                    && !send(&mut socket, &AgentRelayMessage::Event {
                                        pane_id, attachment_id, text,
                                    }).await { break; }
                            }
                            Ok(Incoming::Ignore) => {},
                            Err(()) => break,
                        }
                    }
                    Some(Ok(Message::Ping(bytes)))=>if socket.send(Message::Pong(bytes)).await.is_err(){break;},
                    Some(Ok(Message::Pong(_)))=>{},
                    _=>break,
                }
            }
            event=events.recv()=>{
                if !state.tickets.valid(generation,expires) {break;}
                let Ok(event)=event else {break;}; // A lagged stream must recover from a new snapshot.
                let Ok(frames) = route.events(event, &state.agents, false, None) else { break; };
                let mut failed = false;
                for frame in frames {
                    if !matches!(tokio::time::timeout(Duration::from_secs(3), socket.send(Message::Text(frame.into()))).await, Ok(Ok(()))) {
                        failed = true;
                        break;
                    }
                }
                if failed { break; }
            }
            ()=&mut lease=>break,
            changed=revocations.changed()=>if changed.is_err() || !state.tickets.valid(generation,expires) {break;},
        }
    }
    drop(tx);
    // Drain at most the bounded queue, then release command sequence bookkeeping.
    tokio::spawn(async move {
        let _ = worker.await;
        for detach in route.close() {
            state.agents.handle(detach).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_protocol::route_ticket_hash;
    #[test]
    fn accepted_leases_survive_outages_but_not_expiry_or_revocation() {
        let tickets = Tickets::default();
        let now = unix_time();
        assert!(!tickets.authorize(
            route_ticket_hash("ticket"),
            now + 30,
            "https://stoa.example.com".into()
        ));
        tickets.online(true);
        assert!(tickets.authorize(
            route_ticket_hash("ticket"),
            now + 30,
            "https://stoa.example.com".into()
        ));
        assert!(
            tickets
                .consume("wrong", "https://stoa.example.com")
                .is_none()
        );
        let (generation, expires) = tickets
            .consume("ticket", "https://stoa.example.com")
            .unwrap();
        assert!(
            tickets
                .consume("ticket", "https://stoa.example.com")
                .is_none()
        );
        assert!(tickets.valid(generation, expires));
        assert!(!tickets.authorize(
            route_ticket_hash("expired"),
            now,
            "https://stoa.example.com".into()
        ));
        assert!(!tickets.authorize(
            route_ticket_hash("long"),
            now + AGENT_DIRECT_LEASE_SECONDS + 6,
            "https://stoa.example.com".into()
        ));
        assert!(tickets.authorize(
            route_ticket_hash("unused"),
            expires,
            "https://stoa.example.com".into()
        ));
        tickets.online(false);
        assert!(tickets.valid(generation, expires));
        assert!(!tickets.valid(generation, unix_time()));
        assert!(!tickets.authorize(
            route_ticket_hash("offline"),
            expires,
            "https://stoa.example.com".into()
        ));
        assert!(
            tickets
                .consume("ticket", "https://stoa.example.com")
                .is_none()
        );
        tickets.online(true);
        assert!(
            tickets
                .consume("unused", "https://stoa.example.com")
                .is_none()
        );
        assert!(tickets.valid(generation, expires));
        tickets.revoke();
        assert!(!tickets.valid(generation, expires));
        tickets.online(true);
        assert!(!tickets.valid(generation, expires));
    }
}
