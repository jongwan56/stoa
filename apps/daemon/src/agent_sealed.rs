//! The Agent relay handshake and sealed payloads shared by its remote and local carriers.
use std::collections::{HashMap, HashSet};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use stoa_domain::PaneId;
use stoa_protocol::{
    AgentAdmission, AgentClientMessage, AgentDaemonMessage, AgentKeyAgreement, AgentShareNotice,
    AgentShareRoute, AgentWireClient, RelayAdmissionError, ShareCommand, share_command,
};
use uuid::Uuid;

use crate::{
    agent::AgentManager,
    e2e::{
        StreamContext, StreamDirection, StreamKeyRef, StreamKind, StreamOpener, StreamSealer,
        agent_aad, seal_json,
    },
};

type Address = (PaneId, Uuid);

struct Attachment {
    up: StreamOpener,
    down: StreamSealer,
    started: bool,
    /// The attach was handed to the command queue, so the Daemon holds it and a detach must
    /// follow. Set when the attach is decoded, before it is submitted, so a route that ends in
    /// between still detaches it; cleared when a full queue refuses it, which leaves nothing to
    /// detach.
    queued: bool,
    guest: Option<AgentShareRoute>,
    guest_forks: HashSet<Uuid>,
    guest_downloads: HashSet<Uuid>,
    /// The language the attaching device reads, when the Server named it.
    language: Option<stoa_text::Language>,
}

#[derive(Default)]
pub(crate) struct AgentSealedRoute {
    attachments: HashMap<Address, Attachment>,
    publish_pending_question: bool,
}

pub(crate) enum Incoming {
    Reply(String),
    /// An attachment ended: its detach, when the Daemon holds its attach, and the reply that tells
    /// the client.
    Close(Address, Option<AgentClientMessage>, Option<String>),
    /// A command with the attaching device's language, when known.
    Command(
        AgentClientMessage,
        Option<AgentShareNotice>,
        Option<stoa_text::Language>,
    ),
    Ignore,
}

fn encode_json(value: &impl serde::Serialize) -> Result<String, ()> {
    serde_json::to_string(value).map_err(|_| ())
}

fn bounded_stream(value: &str) -> Result<Vec<u8>, ()> {
    if value.len() > stoa_protocol::AGENT_FRAME_CIPHERTEXT_LIMIT {
        return Err(());
    }
    URL_SAFE_NO_PAD.decode(value).map_err(|_| ())
}

impl AgentSealedRoute {
    pub(crate) fn shared(publish_pending_question: bool) -> Self {
        Self {
            publish_pending_question,
            ..Self::default()
        }
    }

    pub(crate) async fn receive(
        &mut self,
        text: &str,
        manager: &AgentManager,
        accept_guest: bool,
    ) -> Result<Incoming, ()> {
        let wire: AgentWireClient = serde_json::from_str(text).map_err(|_| ())?;
        let (pane_id, attachment_id) = wire.address();
        if attachment_id.is_nil() {
            return Err(());
        }
        let address = (pane_id, attachment_id);
        match wire {
            AgentWireClient::Attach {
                client_salt,
                g,
                share,
                language,
                ..
            } => {
                if self.attachments.contains_key(&address) {
                    return Ok(self.close_attachment(address));
                }
                let language = language.as_deref().and_then(stoa_text::Language::parse);
                let attach = self
                    .attach(
                        address,
                        &client_salt,
                        g,
                        share,
                        language,
                        manager,
                        accept_guest,
                    )
                    .await;
                Ok(Incoming::Reply(match attach {
                    Ok(value) => encode_json(&value)?,
                    Err(code) => encode_json(&AgentAdmission::Error {
                        pane_id,
                        attachment_id,
                        code,
                    })?,
                }))
            }
            AgentWireClient::Detach { .. } => {
                if !self
                    .attachments
                    .remove(&address)
                    .is_some_and(|attachment| attachment.queued)
                {
                    return Ok(Incoming::Ignore);
                }
                Ok(Incoming::Command(
                    AgentClientMessage::Detach {
                        pane_id,
                        attachment_id,
                    },
                    None,
                    None,
                ))
            }
            AgentWireClient::Command {
                sealed,
                operation_id,
                sequence,
                ..
            } => {
                let Some(stream) = self.attachments.get_mut(&address) else {
                    return Ok(Incoming::Ignore);
                };
                let result =
                    decode_command(stream, address, &sealed, operation_id, sequence.as_deref());
                let Ok((command, payload)) = result else {
                    return Ok(self.close_attachment(address));
                };
                if let Some(share) = stream.guest
                    && share_command(share.mode, &payload) == ShareCommand::Deny
                    && !matches!(command, AgentClientMessage::Attach { .. })
                {
                    let receipt = AgentDaemonMessage::CommandReceipt {
                        pane_id,
                        attachment_id,
                        operation_id: operation_id.ok_or(())?,
                        accepted: false,
                        code: "share_forbidden".into(),
                        upload_offset: None,
                        refusal: None,
                    };
                    let json = serde_json::to_value(receipt).map_err(|_| ())?;
                    return Ok(Incoming::Reply(seal_frame(
                        &mut stream.down,
                        &json,
                        address,
                        true,
                    )?));
                }
                if stream.guest.is_some()
                    && let Some(id) = operation_id
                {
                    if matches!(command, AgentClientMessage::ForkAgent { .. })
                        && stream.guest_forks.len() < 256
                    {
                        stream.guest_forks.insert(id);
                    } else if payload["action"]["method"] == "attachmentDownload"
                        && stream.guest_downloads.len() < 256
                    {
                        stream.guest_downloads.insert(id);
                    }
                }
                let notice = stream
                    .guest
                    .filter(|share| share_command(share.mode, &payload) == ShareCommand::Request)
                    .map(|_| AgentShareNotice::ShareRequestAdmitted {
                        pane_id,
                        attachment_id,
                    });
                Ok(Incoming::Command(command, notice, stream.language))
            }
        }
    }

    #[expect(clippy::too_many_arguments)]
    async fn attach(
        &mut self,
        address: Address,
        salt: &str,
        generation: Option<u32>,
        share: Option<AgentShareRoute>,
        language: Option<stoa_text::Language>,
        manager: &AgentManager,
        accept_guest: bool,
    ) -> Result<AgentKeyAgreement, RelayAdmissionError> {
        use RelayAdmissionError::*;
        if self.attachments.len() >= 256 || salt.len() != 22 || (!accept_guest && share.is_some()) {
            return Err(InvalidAttach);
        }
        let client_salt = URL_SAFE_NO_PAD
            .decode(salt)
            .ok()
            .and_then(|value| value.try_into().ok())
            .ok_or(InvalidAttach)?;
        let (root, key_ref) = if let Some(share) = share {
            if generation.is_some() {
                return Err(InvalidAttach);
            }
            let key: Vec<u8> =
                sqlx::query_scalar("SELECT key FROM e2e_share_keys WHERE key_share_id = ?")
                    .bind(share.key_share_id.to_string())
                    .fetch_optional(manager.relay_database())
                    .await
                    .map_err(|_| AttachmentUnavailable)?
                    .ok_or(KeysMissing)?;
            (
                key.try_into().map_err(|_| KeysMissing)?,
                StreamKeyRef::Share {
                    key_share_id: share.key_share_id,
                },
            )
        } else {
            let relay = manager.relay_key();
            if relay.rotating {
                return Err(KeyRotating);
            }
            let (active, root) = relay.active.ok_or(KeysMissing)?;
            if generation != Some(active) {
                return Err(KeyGenerationStale);
            }
            (
                root,
                StreamKeyRef::Host {
                    daemon_id: manager.relay_daemon_id(),
                    generation: active,
                },
            )
        };
        let host_salt = rand::random();
        let (pane_id, attachment_id) = address;
        let context = StreamContext {
            kind: StreamKind::Agent,
            pane_id,
            attachment_id,
            key_ref,
            client_salt,
            host_salt,
        };
        self.attachments.insert(
            address,
            Attachment {
                up: StreamOpener::new(&context.key(&root, StreamDirection::Up)),
                down: StreamSealer::new(&context.key(&root, StreamDirection::Down)),
                started: false,
                queued: false,
                guest: share,
                guest_forks: HashSet::new(),
                guest_downloads: HashSet::new(),
                language,
            },
        );
        Ok(AgentKeyAgreement::Keyed {
            pane_id,
            attachment_id,
            host_salt: URL_SAFE_NO_PAD.encode(host_salt),
        })
    }

    fn close_attachment(&mut self, (pane_id, attachment_id): Address) -> Incoming {
        let address = (pane_id, attachment_id);
        let mut queued = false;
        let reply = self.attachments.remove(&address).and_then(|mut stream| {
            queued = stream.queued;
            seal_frame(
                &mut stream.down,
                &json!({ "type": "streamClosed", "paneId": pane_id, "attachmentId": attachment_id }),
                address,
                stream.guest.is_some(),
            ).ok()
        });
        Incoming::Close(
            address,
            queued.then_some(AgentClientMessage::Detach {
                pane_id,
                attachment_id,
            }),
            reply,
        )
    }

    /// A full queue refused the attach of `address`: the Daemon never held it, so nothing is
    /// detached for it.
    pub(crate) fn attach_refused(&mut self, address: Address) {
        if let Some(attachment) = self.attachments.get_mut(&address) {
            attachment.queued = false;
        }
    }

    /// Detaches for the attachments the Daemon holds, so a route that ends leaves none behind.
    pub(crate) fn close(self) -> impl Iterator<Item = AgentClientMessage> {
        self.attachments
            .into_iter()
            .filter(|(_, attachment)| attachment.queued)
            .map(|((pane_id, attachment_id), _)| AgentClientMessage::Detach {
                pane_id,
                attachment_id,
            })
    }

    /// Member global events use the Host key. A guest receives a separate copy under its
    /// attachment key, with all original event fields (including the cursor) inside.
    pub(crate) fn events(
        &mut self,
        event: AgentDaemonMessage,
        manager: &AgentManager,
        shared: bool,
        notice: Option<&stoa_protocol::AgentNotice>,
    ) -> Result<Vec<String>, ()> {
        let pane = event.pane_id();
        let target = event.attachment_id();
        let mut result = Vec::new();
        if shared
            && let Some(attachment) = target
            && let Some(stream) = self.attachments.get_mut(&(pane, attachment))
            && stream.guest.is_some()
            && let Some(notice) = share_result(stream, &event, pane, attachment)
        {
            result.push(encode_json(&notice)?);
        }
        // Direct connections subscribe to the Host broadcast, including other Panes.
        if !shared
            && !self.attachments.iter().any(|(&(id, attachment), stream)| {
                id == pane && stream.started && target.is_none_or(|t| t == attachment)
            })
        {
            return Ok(result);
        }
        for frame in crate::agent_wire::prepare(event)? {
            let payload = frame.routing()?;
            let mut send_member_copy = false;
            if target.is_none()
                && shared
                && let Some((generation, key)) = manager.relay_key().active
            {
                let kind = payload["type"].as_str().ok_or(())?;
                let purpose = format!("runtime.{kind}");
                if let Ok(sealed) = seal_json(
                    &key,
                    manager.relay_daemon_id(),
                    generation,
                    &purpose,
                    frame.json.as_bytes(),
                ) {
                    let mut outer = public_event(&payload, kind);
                    if self.publish_pending_question
                        && kind == "statusSnapshot"
                        && let Some(question) = payload.get("pendingQuestion")
                    {
                        outer["pendingQuestion"] = question.clone();
                    }
                    outer["paneId"] = json!(pane);
                    outer["sealed"] = json!(sealed);
                    if let Some(notice) = notice {
                        outer["notice"] = json!(notice);
                    }
                    result.push(encode_json(&outer)?);
                } else {
                    // A large timeline item can exceed the Host-value bound and
                    // still fit an attachment frame.
                    send_member_copy = true;
                }
            }
            for (address, stream) in &mut self.attachments {
                if stream.started
                    && address.0 == pane
                    && (target == Some(address.1)
                        || target.is_none()
                            && (!shared || send_member_copy || stream.guest.is_some()))
                {
                    let wire = seal_json_frame(
                        &mut stream.down,
                        &payload,
                        frame.json.as_bytes(),
                        *address,
                        stream.guest.is_some(),
                    )?;
                    // The Server needs only the opaque signed-in route; direct carriers use the
                    // same routing wrapper so the Web applies one receive path.
                    if shared {
                        result.push(wire);
                    } else {
                        result.push(encode_json(&stoa_protocol::AgentRelayMessage::Event {
                            pane_id: address.0,
                            attachment_id: address.1,
                            text: wire,
                        })?);
                    }
                }
            }
        }
        Ok(result)
    }
}

fn share_result(
    stream: &mut Attachment,
    event: &AgentDaemonMessage,
    pane_id: PaneId,
    attachment_id: Uuid,
) -> Option<AgentShareNotice> {
    match event {
        AgentDaemonMessage::ForkCreated {
            fork_pane_id,
            operation_id,
            ..
        } if stream.guest_forks.remove(operation_id) => Some(AgentShareNotice::ShareForkCreated {
            pane_id,
            attachment_id,
            fork_pane_id: *fork_pane_id,
        }),
        AgentDaemonMessage::ProviderActionResult {
            result: stoa_protocol::AgentProviderActionResult::Provider { value },
            operation_id,
            ..
        } if stream.guest_downloads.remove(operation_id) => {
            Some(AgentShareNotice::ShareDownloadAllowed {
                pane_id,
                attachment_id,
                session_id: value.get("sessionId")?.as_str()?.parse().ok()?,
            })
        }
        _ => None,
    }
}

fn decode_command(
    attachment: &mut Attachment,
    address: Address,
    sealed: &str,
    operation_id: Option<Uuid>,
    sequence: Option<&str>,
) -> Result<(AgentClientMessage, Value), ()> {
    let plaintext = attachment
        .up
        .open(
            &agent_aad(address.0, address.1, "command"),
            &bounded_stream(sealed)?,
        )
        .map_err(|_| ())?;
    let value: Value = serde_json::from_slice(&plaintext).map_err(|_| ())?;
    let command: AgentClientMessage = serde_json::from_value(value.clone()).map_err(|_| ())?;
    let inner_op = value["operationId"]
        .as_str()
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| ())?;
    let inner_seq = value["sequence"].as_u64().map(|value| value.to_string());
    if (command.pane_id(), command.attachment_id()) != address
        || operation_id != inner_op
        || sequence != inner_seq.as_deref()
        || attachment.started == matches!(command, AgentClientMessage::Attach { .. })
        || matches!(command, AgentClientMessage::Detach { .. })
    {
        return Err(());
    }
    attachment.started = true;
    if matches!(command, AgentClientMessage::Attach { .. }) {
        attachment.queued = true;
    }
    Ok((command, value))
}

fn seal_frame(
    sealer: &mut StreamSealer,
    value: &Value,
    address: Address,
    guest: bool,
) -> Result<String, ()> {
    seal_json_frame(
        sealer,
        value,
        &serde_json::to_vec(value).map_err(|_| ())?,
        address,
        guest,
    )
}

fn seal_json_frame(
    sealer: &mut StreamSealer,
    value: &Value,
    json: &[u8],
    (pane, attachment): Address,
    guest: bool,
) -> Result<String, ()> {
    let kind = value["type"].as_str().ok_or(())?;
    let encrypted = sealer
        .seal(&agent_aad(pane, attachment, kind), json)
        .map_err(|_| ())?;
    let mut outer = public_event(value, kind);
    if guest && let Some(fields) = outer.as_object_mut() {
        fields.remove("streamEpoch");
        fields.remove("runtimeSequence");
    }
    outer["paneId"] = json!(pane);
    outer["attachmentId"] = json!(attachment);
    outer["sealed"] = json!(URL_SAFE_NO_PAD.encode(encrypted));
    encode_json(&outer)
}

fn public_event(value: &Value, kind: &str) -> Value {
    let mut result = json!({ "type": kind });
    let public: &[&str] = match kind {
        "snapshot" => &["chunkIndex", "chunkCount"],
        "turnState" => &["streamEpoch", "runtimeSequence", "turnId", "state"],
        "statusSnapshot" => &[
            "streamEpoch",
            "runtimeSequence",
            "turnId",
            "state",
            "hostUpdate",
        ],
        "attention" => &[
            "streamEpoch",
            "runtimeSequence",
            "reason",
            "turnId",
            "requestId",
            "timestamp",
        ],
        "attentionCleared" => &["streamEpoch", "runtimeSequence"],
        "attentionResolved" => &["streamEpoch", "runtimeSequence", "requestId"],
        "commandReceipt" => &["operationId", "accepted", "code"],
        "projectionCreated" => &["projectionPaneId"],
        "forkCreated" => &["forkPaneId"],
        _ => &[],
    };
    for &field in public {
        if let Some(data) = value.get(field) {
            result[field] = if field == "runtimeSequence" {
                json!(data.as_u64().map(|number| number.to_string()))
            } else {
                data.clone()
            };
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachment(pane_id: PaneId, attachment_id: Uuid) -> Attachment {
        let context = StreamContext {
            kind: StreamKind::Agent,
            pane_id,
            attachment_id,
            key_ref: StreamKeyRef::Host {
                daemon_id: stoa_domain::DaemonId::new(),
                generation: 1,
            },
            client_salt: [1; 16],
            host_salt: [2; 16],
        };
        let root = [3; 32];
        Attachment {
            up: StreamOpener::new(&context.key(&root, StreamDirection::Up)),
            down: StreamSealer::new(&context.key(&root, StreamDirection::Down)),
            started: true,
            queued: false,
            guest: None,
            guest_forks: HashSet::new(),
            guest_downloads: HashSet::new(),
            language: None,
        }
    }

    #[test]
    fn provider_routing_keeps_the_full_event_inside_each_attachment_frame() {
        let pane = PaneId::new();
        let event = AgentDaemonMessage::Provider {
            pane_id: pane,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 17,
            envelope: json!({"item":{"type":"assistant_message","text":"받은 답변"}}),
        };
        let frames = crate::agent_wire::prepare(event.clone()).unwrap();
        assert_eq!(frames.len(), 1);
        let frame = &frames[0];
        let routing = frame.routing().unwrap();
        for guest in [true, false] {
            let attachment = Uuid::now_v7();
            let key = [u8::from(guest); 32];
            let mut down = StreamSealer::new(&key);
            let mut opener = StreamOpener::new(&key);
            let aad = agent_aad(pane, attachment, "provider");
            for _ in 0..2 {
                let wire = seal_json_frame(
                    &mut down,
                    &routing,
                    frame.json.as_bytes(),
                    (pane, attachment),
                    guest,
                )
                .unwrap();
                let mut outer: Value = serde_json::from_str(&wire).unwrap();
                let bytes = URL_SAFE_NO_PAD
                    .decode(
                        outer
                            .as_object_mut()
                            .unwrap()
                            .remove("sealed")
                            .unwrap()
                            .as_str()
                            .unwrap(),
                    )
                    .unwrap();
                assert_eq!(
                    outer,
                    json!({"type":"provider","paneId":pane,"attachmentId":attachment})
                );
                let plain = opener.open(&aad, &bytes).unwrap();
                assert_eq!(
                    serde_json::from_slice::<AgentDaemonMessage>(&plain).unwrap(),
                    event
                );
            }
        }
    }

    /// An ended route detaches only what the Daemon took: an attach a full queue refused left
    /// nothing behind, so its detach would only pile up behind the same full queue.
    #[test]
    fn an_ended_route_detaches_only_the_attachments_whose_attach_was_queued() {
        let pane = PaneId::new();
        let (taken, refused) = (Uuid::now_v7(), Uuid::now_v7());
        let mut route = AgentSealedRoute::default();
        route
            .attachments
            .insert((pane, taken), attachment(pane, taken));
        route
            .attachments
            .insert((pane, refused), attachment(pane, refused));
        for address in [(pane, taken), (pane, refused)] {
            route.attachments.get_mut(&address).unwrap().queued = true;
        }
        route.attach_refused((pane, refused));
        let detached: Vec<_> = route
            .close()
            .map(|message| message.attachment_id())
            .collect();
        assert_eq!(detached, [taken]);
    }
}
