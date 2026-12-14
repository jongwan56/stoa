//! Content-free timings for the first authoritative response on an attachment.
use std::{collections::BTreeMap, time::Instant};

use crate::hub::{AgentFrame, AgentFrameKind};
use stoa_domain::PaneId;
use uuid::Uuid;

pub struct AttachTiming {
    started: Instant,
    forwarded: Instant,
    first_frame: Option<Instant>,
    last_frame: Option<Instant>,
    bytes: usize,
    chunks: usize,
    queue_ms: f64,
    ingress_ms: f64,
    write_ms: f64,
}

impl AttachTiming {
    pub fn new(started: Instant, forwarded: Instant) -> Self {
        Self {
            started,
            forwarded,
            first_frame: None,
            last_frame: None,
            bytes: 0,
            chunks: 0,
            queue_ms: 0.0,
            ingress_ms: 0.0,
            write_ms: 0.0,
        }
    }

    /// Reuse the gateway's parsed header; only byte counts and timestamps are retained.
    pub fn observe(
        &mut self,
        frame: &AgentFrame,
        dequeued: Instant,
        attachment: Uuid,
    ) -> Option<&'static str> {
        let (index, count, result) = match frame.kind {
            AgentFrameKind::Error => return Some("error"),
            AgentFrameKind::Other => return None,
            AgentFrameKind::Snapshot { index, count } => (index, count, "snapshot"),
            AgentFrameKind::WorkspaceReady { attachment_id } if attachment_id == attachment => {
                (0, 1, "workspaceReady")
            }
            AgentFrameKind::WorkspaceReady { .. } => return None,
        };
        self.first_frame.get_or_insert(frame.received_at);
        self.last_frame = Some(frame.received_at);
        self.bytes = self.bytes.saturating_add(frame.text.len());
        self.chunks += 1;
        self.ingress_ms = self.ingress_ms.max(ms(frame.received_at, frame.routed_at));
        self.queue_ms = self.queue_ms.max(ms(frame.routed_at, dequeued));
        if count > 0 && index.checked_add(1) == Some(count) {
            Some(result)
        } else {
            None
        }
    }

    pub fn wrote(&mut self, started: Instant, finished: Instant) {
        if self.last_frame.is_some() {
            self.write_ms += ms(started, finished);
        }
    }

    fn values(&self) -> BTreeMap<&'static str, f64> {
        let mut values = BTreeMap::from([
            ("lookupMs", ms(self.started, self.forwarded)),
            ("bytes", self.bytes as f64),
            ("chunks", self.chunks as f64),
            ("queueMs", self.queue_ms),
            ("ingressMs", self.ingress_ms),
            ("writeMs", self.write_ms),
        ]);
        if let Some(first) = self.first_frame {
            values.insert("relayMs", ms(self.forwarded, first));
            values.insert("streamMs", ms(first, self.last_frame.unwrap_or(first)));
        }
        values
    }

    /// Emits `server.agent_attach`, whose trace ID is the attachment, so it joins the Web's and
    /// the Daemon's events for the same attachment.
    pub fn finish(self, key: (PaneId, Uuid), result: &'static str) {
        let mut event = stoa_telemetry::event("server.agent_attach")
            .duration(self.started.elapsed())
            .trace(key.1.as_u128())
            .attr("pane", key.0.to_string())
            .attr("route", "shared")
            .attr("result", result);
        for (name, value) in self.values() {
            event = event.value(name, value);
        }
        event.emit();
    }
}

fn ms(start: Instant, end: Instant) -> f64 {
    end.saturating_duration_since(start).as_secs_f64() * 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn separates_relay_wait_ingress_queue_and_chunk_transfer_without_content() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut timing = AttachTiming::new(start, at(5));
        let first = AgentFrame {
            text: "private content".into(),
            kind: AgentFrameKind::Snapshot { index: 0, count: 2 },
            received_at: at(205),
            routed_at: at(208),
        };
        assert_eq!(timing.observe(&first, at(210), Uuid::nil()), None);
        timing.wrote(at(210), at(212));
        let last = AgentFrame {
            text: "last chunk".into(),
            kind: AgentFrameKind::Snapshot { index: 1, count: 2 },
            received_at: at(225),
            routed_at: at(226),
        };
        assert_eq!(
            timing.observe(&last, at(228), Uuid::nil()),
            Some("snapshot")
        );
        timing.wrote(at(228), at(230));
        let values = timing.values();
        assert_eq!(values["lookupMs"], 5.0);
        assert_eq!(values["relayMs"], 200.0);
        assert_eq!(values["streamMs"], 20.0);
        assert_eq!(values["ingressMs"], 3.0);
        assert_eq!(values["queueMs"], 2.0);
        assert_eq!(values["writeMs"], 4.0);
        assert_eq!(values["chunks"], 2.0);
        assert_eq!(values["bytes"], (first.text.len() + last.text.len()) as f64);
        assert!(!serde_json::to_string(&values).unwrap().contains("private"));
    }

    #[test]
    fn early_live_events_and_missing_snapshots_do_not_become_success_samples() {
        let now = Instant::now();
        let mut timing = AttachTiming::new(now, now);
        let mut frame = AgentFrame {
            text: "not retained".into(),
            kind: AgentFrameKind::Other,
            received_at: now,
            routed_at: now,
        };
        assert_eq!(timing.observe(&frame, now, Uuid::nil()), None);
        assert!(!timing.values().contains_key("relayMs"));
        frame.kind = AgentFrameKind::Error;
        assert_eq!(timing.observe(&frame, now, Uuid::nil()), Some("error"));
        assert_eq!(timing.values()["bytes"], 0.0);
    }

    #[tokio::test]
    async fn original_work_ready_is_measured_only_for_its_attachment_without_rewriting_the_frame() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let pane = PaneId::new();
        let attachment = Uuid::now_v7();
        let other = Uuid::now_v7();
        let (_, mut receiver) = hub
            .register_agent_client(pane, attachment, "attach".into())
            .await;
        let start = Instant::now();
        let mut timing = AttachTiming::new(start, start);
        let text = serde_json::json!({
            "type": "provider", "paneId": pane, "streamEpoch": attachment, "runtimeSequence": 0,
            "envelope": {"attachmentId": attachment, "workspaceReady": true},
            "futureField": "preserved"
        })
        .to_string();
        assert!(hub.route_agent_from_daemon(text.clone()).await.delivered);
        let frame = receiver.recv().await.unwrap();
        assert_eq!(frame.text, text);
        assert_eq!(timing.observe(&frame, Instant::now(), other), None);
        assert!(!timing.values().contains_key("relayMs"));
        assert_eq!(
            timing.observe(&frame, Instant::now(), attachment),
            Some("workspaceReady")
        );
        assert_eq!(timing.values()["chunks"], 1.0);
        assert_eq!(timing.values()["bytes"], text.len() as f64);
    }
}
