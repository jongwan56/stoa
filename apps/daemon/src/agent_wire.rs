//! Lossless, explicitly indexed timeline transfers for the Agent relay protocol.
use stoa_protocol::{AGENT_MAX_MESSAGE_BYTES, AgentDaemonMessage};

const CHUNK_BYTES: usize = 1024 * 1024;

/// The serialized inner frame is also the plaintext for every recipient. Only the
/// routing fields are needed outside it. Provider events expose just their type.
pub(crate) struct Frame {
    provider: bool,
    pub(crate) json: String,
}

pub(crate) fn prepare(message: AgentDaemonMessage) -> Result<Vec<Frame>, ()> {
    if matches!(message, AgentDaemonMessage::Provider { .. }) {
        let json = serde_json::to_string(&message).map_err(|_| ())?;
        // The whole message fitting implies its envelope needs no splitting.
        if json.len() <= CHUNK_BYTES {
            return Ok(vec![Frame {
                provider: true,
                json,
            }]);
        }
    }
    Ok(encode(message)
        .into_iter()
        .map(|json| Frame {
            provider: false,
            json,
        })
        .collect())
}

impl Frame {
    // Decode one chunk at a time. Keeping the decoded copies of all snapshot
    // chunks alive together would double the peak size of a large transfer.
    pub(crate) fn routing(&self) -> Result<serde_json::Value, ()> {
        if self.provider {
            Ok(serde_json::json!({"type": "provider"}))
        } else {
            serde_json::from_str(&self.json).map_err(|_| ())
        }
    }
}

/// What the Pane shows in place of something too large to send it. A message of no attachment
/// reaches every device showing the Pane, each of which reads it in its own language.
fn too_large(pane_id: stoa_domain::PaneId, attachment_id: Option<uuid::Uuid>) -> String {
    let (message, said) = stoa_protocol::agent_text!("daemon.agent.itemTooLarge");
    serde_json::to_string(&AgentDaemonMessage::Error {
        pane_id,
        attachment_id,
        code: "agent_message_too_large".into(),
        message,
        message_text: Some(said),
    })
    .expect("Agent error is serializable")
}

/// Prepare the entire batch before writing anything. An unsplittable message must
/// not publish a partial snapshot or disconnect the shared Host connection.
fn encode(message: AgentDaemonMessage) -> Vec<String> {
    let pane_id = message.pane_id();
    let attachment_id = message.attachment_id();
    let mut messages = Vec::new();
    if split_provider_payload(message)
        .and_then(|parts| {
            for part in parts {
                split(part, &mut messages)?;
            }
            Ok(())
        })
        .is_err()
    {
        tracing::warn!(%pane_id, "Agent message cannot fit within relay limit");
        crate::telemetry::error(crate::telemetry::ErrorKind::RelayLimit, Some(pane_id)).emit();
        return vec![too_large(pane_id, attachment_id)];
    }
    let count = u32::try_from(messages.len()).unwrap_or(u32::MAX);
    let encoded = messages
        .into_iter()
        .enumerate()
        .map(|(index, mut message)| {
            if let AgentDaemonMessage::Snapshot {
                chunk_index,
                chunk_count,
                ..
            } = &mut message
            {
                *chunk_index = u32::try_from(index).unwrap_or(u32::MAX);
                *chunk_count = count;
            }
            let encoded = serde_json::to_string(&message).map_err(|_| ())?;
            (encoded.len() <= stoa_protocol::AGENT_FRAME_PLAINTEXT_LIMIT)
                .then_some(encoded)
                .ok_or(())
        })
        .collect::<Result<Vec<_>, ()>>();
    encoded.unwrap_or_else(|()| vec![too_large(pane_id, attachment_id)])
}

/// Native provider payloads remain opaque and are reassembled before applying
/// their sequence. Snapshot headers still reach Server status/read bookkeeping.
fn split_provider_payload(mut message: AgentDaemonMessage) -> Result<Vec<AgentDaemonMessage>, ()> {
    use serde_json::{Value, json};
    use stoa_protocol::AgentProviderActionResult;
    let value = match &mut message {
        AgentDaemonMessage::Snapshot { snapshot, .. } => snapshot.provider_state.take(),
        AgentDaemonMessage::Provider { envelope, .. } => Some(std::mem::take(envelope)),
        AgentDaemonMessage::ProviderActionResult {
            result: AgentProviderActionResult::Provider { value },
            ..
        } => Some(std::mem::take(value)),
        _ => None,
    };
    let Some(value) = value else {
        return Ok(vec![message]);
    };
    let put = |message: &mut AgentDaemonMessage, value: Value| match message {
        AgentDaemonMessage::Snapshot { snapshot, .. } => snapshot.provider_state = Some(value),
        AgentDaemonMessage::Provider { envelope, .. } => *envelope = value,
        AgentDaemonMessage::ProviderActionResult {
            result: AgentProviderActionResult::Provider { value: result },
            ..
        } => *result = value,
        _ => unreachable!(),
    };
    let text = serde_json::to_string(&value).map_err(|_| ())?;

    if text.len() <= CHUNK_BYTES {
        put(&mut message, value);
        return Ok(vec![message]);
    }
    if text.len() > stoa_protocol::AGENT_FRAME_PLAINTEXT_LIMIT {
        return Err(());
    }
    let id = uuid::Uuid::now_v7();
    let mut pieces = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let mut end = (start + CHUNK_BYTES).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        pieces.push(&text[start..end]);
        start = end;
    }
    let mut frames = Vec::new();
    for (index, piece) in pieces.iter().enumerate() {
        let mut frame = message.clone();
        if index > 0
            && let AgentDaemonMessage::Snapshot { snapshot, .. } = &mut frame
        {
            snapshot.items.clear();
            snapshot.metadata = Default::default();
        }
        put(
            &mut frame,
            json!({"stoaTransfer":{"id":id,"index":index,"count":pieces.len(),"text":piece}}),
        );
        frames.push(frame);
    }
    Ok(frames)
}

fn split(mut message: AgentDaemonMessage, frames: &mut Vec<AgentDaemonMessage>) -> Result<(), ()> {
    if let AgentDaemonMessage::Snapshot { chunk_count, .. } = &mut message {
        *chunk_count = u32::MAX;
    }
    let encoded = serde_json::to_vec(&message).map_err(|_| ())?;
    if encoded.len() <= AGENT_MAX_MESSAGE_BYTES {
        frames.push(message);
        return Ok(());
    }
    drop(encoded);
    match message {
        AgentDaemonMessage::Snapshot {
            pane_id,
            attachment_id,
            transfer_id,
            chunk_index,
            chunk_count,
            mut snapshot,
        } if snapshot.items.len() > 1 => {
            let remaining = snapshot.items.split_off(snapshot.items.len() / 2);
            let continuation = AgentDaemonMessage::Snapshot {
                pane_id,
                attachment_id,
                transfer_id,
                chunk_index,
                chunk_count,
                snapshot: Box::new(stoa_protocol::AgentRuntimeSnapshot {
                    items: remaining,
                    provider_state: None,
                    metadata: Default::default(),
                    ..*snapshot.clone()
                }),
            };
            split(
                AgentDaemonMessage::Snapshot {
                    pane_id,
                    attachment_id,
                    transfer_id,
                    chunk_index,
                    chunk_count,
                    snapshot,
                },
                frames,
            )?;
            split(continuation, frames)
        }
        message => {
            frames.push(message);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use stoa_domain::PaneId;
    use stoa_protocol::{AgentRuntimeSnapshot, AgentTimelineItem};
    use uuid::Uuid;

    fn items() -> Vec<AgentTimelineItem> {
        (0..8)
            .map(|id| {
                serde_json::from_value(json!({
            "id":id.to_string(), "turnId":"turn", "kind":"finalAnswer", "status":"completed",
            // Include escaping and multi-byte characters; raw text length is not wire length.
            "text":"한글\n\"\\".repeat(80_000)
        })).unwrap()
            })
            .collect()
    }

    fn snapshot(items: Vec<AgentTimelineItem>) -> AgentDaemonMessage {
        AgentDaemonMessage::Snapshot {
            pane_id: PaneId::new(),
            attachment_id: Uuid::now_v7(),
            transfer_id: Uuid::now_v7(),
            chunk_index: 0,
            chunk_count: 1,
            snapshot: Box::new(
                serde_json::from_value(json!({
                    "streamEpoch":Uuid::now_v7(), "runtimeSequence":42, "threadId":"thread",
                    "turnId":"turn", "state":"running", "items":items, "commandSequence":7,
                    "olderCursor":"older", "newerCursor":"newer", "historyComplete":false
                }))
                .unwrap(),
            ),
        }
    }

    fn transferred_items(frames: &[String]) -> Vec<AgentTimelineItem> {
        let mut chunks = Vec::new();
        for frame in frames {
            match serde_json::from_str::<AgentDaemonMessage>(frame).unwrap() {
                AgentDaemonMessage::Snapshot {
                    chunk_index,
                    chunk_count,
                    snapshot,
                    ..
                } => chunks.push((chunk_index, chunk_count, snapshot.items)),
                other => panic!("unexpected frame: {:?}", other.pane_id()),
            }
        }
        chunks.sort_unstable_by_key(|(index, _, _)| *index);
        assert_eq!(chunks.len(), chunks[0].1 as usize);
        chunks.into_iter().flat_map(|(_, _, items)| items).collect()
    }

    #[test]
    fn large_snapshot_round_trips_without_losing_items_or_runtime_state() {
        let original = snapshot(items());
        let AgentDaemonMessage::Snapshot {
            snapshot: expected, ..
        } = &original
        else {
            unreachable!()
        };
        assert!(serde_json::to_vec(&original).unwrap().len() > AGENT_MAX_MESSAGE_BYTES);
        let frames = encode(original.clone());
        assert!(frames.len() > 1);
        assert_eq!(transferred_items(&frames), expected.items);
        let AgentDaemonMessage::Snapshot {
            snapshot: first, ..
        } = serde_json::from_str(&frames[0]).unwrap()
        else {
            panic!("snapshot first")
        };
        assert_eq!(
            AgentRuntimeSnapshot {
                items: expected.items.clone(),
                ..*first
            },
            **expected
        );
        for frame in &frames {
            let message: AgentDaemonMessage = serde_json::from_str(frame).unwrap();
            assert_eq!(message.pane_id(), original.pane_id());
            assert_eq!(message.attachment_id(), original.attachment_id());
        }
    }

    #[test]
    fn opaque_snapshots_events_and_results_split_without_reinterpreting_native_data() {
        use stoa_protocol::AgentProviderActionResult;
        let value = json!({"timeline":{"rows":[{"item":{"type":"assistant_message","text":"한글\n\"\\".repeat(400_000)}}]},"sequence":42});
        let mut original = snapshot(Vec::new());
        let AgentDaemonMessage::Snapshot { snapshot: body, .. } = &mut original else {
            unreachable!()
        };
        body.provider_state = Some(value.clone());
        let native = AgentDaemonMessage::Provider {
            pane_id: original.pane_id(),
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 42,
            envelope: value.clone(),
        };
        let result = AgentDaemonMessage::ProviderActionResult {
            pane_id: original.pane_id(),
            attachment_id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            result: AgentProviderActionResult::Provider {
                value: value.clone(),
            },
        };
        for original in [original, native, result] {
            let frames = prepare(original.clone())
                .unwrap()
                .into_iter()
                .map(|part| part.json)
                .collect::<Vec<_>>();
            assert!(frames.len() > 1);
            let mut text = String::new();
            let mut transfer = None;
            for (index, frame) in frames.iter().enumerate() {
                assert!(frame.len() <= AGENT_MAX_MESSAGE_BYTES);
                let decoded: AgentDaemonMessage = serde_json::from_str(frame).unwrap();
                assert_eq!(decoded.pane_id(), original.pane_id());
                let payload = match decoded {
                    AgentDaemonMessage::Snapshot {
                        snapshot,
                        chunk_index,
                        chunk_count,
                        ..
                    } => {
                        assert_eq!(chunk_index as usize, index);
                        assert_eq!(chunk_count as usize, frames.len());
                        snapshot.provider_state.unwrap()
                    }
                    AgentDaemonMessage::Provider {
                        envelope,
                        runtime_sequence,
                        ..
                    } => {
                        assert_eq!(runtime_sequence, 42);
                        envelope
                    }
                    AgentDaemonMessage::ProviderActionResult {
                        result: AgentProviderActionResult::Provider { value },
                        ..
                    } => value,
                    other => panic!("unexpected frame {other:?}"),
                };
                let fragment = &payload["stoaTransfer"];
                let id = fragment["id"].as_str().unwrap();
                if let Some(previous) = transfer.as_deref() {
                    assert_eq!(previous, id);
                } else {
                    transfer = Some(id.to_owned());
                }
                assert_eq!(fragment["index"], index);
                assert_eq!(fragment["count"], frames.len());
                text.push_str(fragment["text"].as_str().unwrap());
            }
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&text).unwrap(),
                value
            );
        }
    }

    #[test]
    fn provider_frames_keep_private_fields_only_in_the_original_plaintext() {
        let event = AgentDaemonMessage::Provider {
            pane_id: snapshot(vec![]).pane_id(),
            stream_epoch: uuid::Uuid::now_v7(),
            runtime_sequence: 42,
            envelope: json!({"type":"turnState", "text":"한글\n", "id":"private"}),
        };
        let expected = serde_json::to_string(&event).unwrap();
        let frames = prepare(event).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].json, expected);
        let wire: serde_json::Value = serde_json::from_str(&expected).unwrap();
        assert_eq!(frames[0].routing().unwrap(), json!({"type":wire["type"]}));
    }

    #[test]
    fn small_messages_are_unchanged_and_large_items_are_lossless() {
        let small = snapshot(vec![]);
        assert_eq!(
            encode(small.clone()),
            vec![serde_json::to_string(&small).unwrap()]
        );
        let mut items = items();
        items[7].text = Some("x".repeat(AGENT_MAX_MESSAGE_BYTES + 1));
        let frames = encode(snapshot(items.clone()));
        assert_eq!(transferred_items(&frames), items);
        let large = frames
            .iter()
            .find(|frame| frame.len() > AGENT_MAX_MESSAGE_BYTES)
            .unwrap();
        let sealed_len = ((large.len() + 24) * 4).div_ceil(3);
        assert!(stoa_protocol::valid_agent_stream_payload(
            &"A".repeat(sealed_len)
        ));
    }

    /// An item too large to send is replaced, for every device showing the Pane, by a sentence
    /// each reads in its own language.
    #[test]
    fn an_unsendable_event_says_so_to_every_device_in_its_own_language() {
        let pane_id = PaneId::new();
        let mut item = items().remove(0);
        item.text = Some("x".repeat(stoa_protocol::AGENT_FRAME_PLAINTEXT_LIMIT + 1));
        let frames = encode(AgentDaemonMessage::ItemUpsert {
            pane_id,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 1,
            item,
        });
        let [frame] = frames.as_slice() else {
            panic!("one frame: {frames:?}");
        };
        let AgentDaemonMessage::Error {
            attachment_id,
            message,
            message_text: Some(said),
            ..
        } = serde_json::from_str(frame).unwrap()
        else {
            panic!("an error with its sentence: {frame}");
        };
        assert_eq!(attachment_id, None);
        assert_eq!(said.kind, "daemon.agent.itemTooLarge");
        assert_eq!(message, said.render());
    }

    #[tokio::test]
    async fn bounded_websocket_accepts_entire_snapshot_then_next_event() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::{
            accept_async_with_config, connect_async,
            tungstenite::{Message, protocol::WebSocketConfig},
        };
        let frames = encode(snapshot(items()));
        let expected = frames.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let config = WebSocketConfig::default()
                .max_message_size(Some(AGENT_MAX_MESSAGE_BYTES))
                .max_frame_size(Some(AGENT_MAX_MESSAGE_BYTES));
            let mut socket = accept_async_with_config(stream, Some(config))
                .await
                .unwrap();
            for text in expected {
                assert_eq!(
                    socket.next().await.unwrap().unwrap().to_text().unwrap(),
                    text
                );
            }
            assert!(matches!(
                socket.next().await.unwrap().unwrap(),
                Message::Ping(_)
            ));
            socket
                .send(Message::Text("still connected".into()))
                .await
                .unwrap();
        });
        let (mut socket, _) = connect_async(format!("ws://{address}")).await.unwrap();
        for text in frames {
            socket.send(Message::Text(text.into())).await.unwrap();
        }
        socket.send(Message::Ping(vec![1].into())).await.unwrap();
        loop {
            if let Message::Text(text) = socket.next().await.unwrap().unwrap() {
                assert_eq!(text.as_str(), "still connected");
                break;
            }
        }
        server.await.unwrap();
    }
}
