//! Daemon-side client for the Agent Process Host's sessions, child processes and raw frames.
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicU32, Ordering},
};

use serde_json::Value;
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::AgentBackgroundTask;
use uuid::Uuid;

use super::{
    client::{connect, exchange, host_refusal, no_answer},
    wire::{RawEvent, Request, Response, SessionEnvironment, TempFileSpec, ThinSessionState},
};
use crate::{
    error::{DaemonError, DaemonResult},
    host_endpoint::AsyncReadWrite,
    local_wire,
};

#[derive(Clone)]
pub(crate) struct ThinSessionClient {
    endpoint: PathBuf,
    daemon_id: DaemonId,
    pane_id: PaneId,
    // Shared with the runtime clone that spawns (or replaces) the provider. Only
    // meaningful when matched against the Host's current live PID inventory.
    provider_pid: Arc<AtomicU32>,
}

pub(crate) struct AttachedThinSession {
    pub client: ThinSessionClient,
    pub state: ThinSessionState,
    pub host_generation: u16,
}

pub(crate) struct SpawnedChild {
    pub process_id: Uuid,
    #[cfg_attr(not(all(test, unix)), expect(dead_code))]
    pub pid: Option<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RawRecord {
    pub sequence: u64,
    pub event: RawEvent,
    pub timestamp: String,
}

pub(crate) struct RawStream {
    stream: Box<dyn AsyncReadWrite>,
    /// Keeps a partly read frame. Callers race `next` against other work in `select!`, and a
    /// cancelled read must resume where it stopped, or the stream loses its frame boundaries.
    reader: local_wire::FrameReader,
    #[expect(dead_code)]
    pub oldest: u64,
    pub current: u64,
    pub running: bool,
}

impl RawStream {
    pub(crate) async fn next(&mut self) -> DaemonResult<Option<RawRecord>> {
        match self.reader.read(&mut self.stream).await {
            Ok(Response::RawFrame {
                sequence,
                event,
                timestamp,
            }) => Ok(Some(RawRecord {
                sequence,
                event,
                timestamp,
            })),
            Ok(Response::Error { message, code }) => Err(host_refusal(message, code)),
            Ok(_) => Err(DaemonError::configuration(
                "unexpected Thin Agent Host stream response",
            )),
            Err(error) if is_eof(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Synchronously drains all buffered events up through `self.current`.
    pub(crate) async fn drain_catch_up(&mut self, after: u64) -> DaemonResult<Vec<RawRecord>> {
        let mut frames = Vec::new();
        if after >= self.current {
            return Ok(frames);
        }
        while let Some(record) = self.next().await? {
            let seq = record.sequence;
            let is_exit = matches!(record.event, RawEvent::Exit(_));
            frames.push(record);
            if seq >= self.current || is_exit {
                break;
            }
        }
        Ok(frames)
    }
}

fn is_eof(error: &DaemonError) -> bool {
    error
        .io()
        .is_some_and(|io| matches!(io.kind(), std::io::ErrorKind::UnexpectedEof))
}

impl ThinSessionClient {
    pub(crate) fn new(endpoint: PathBuf, daemon_id: DaemonId, pane_id: PaneId) -> Self {
        Self {
            endpoint,
            daemon_id,
            pane_id,
            provider_pid: Arc::default(),
        }
    }

    pub(crate) fn provider_pid(&self) -> Option<u32> {
        std::num::NonZeroU32::new(self.provider_pid.load(Ordering::Relaxed)).map(|pid| pid.get())
    }

    pub(crate) fn endpoint(&self) -> &Path {
        &self.endpoint
    }

    #[expect(clippy::too_many_arguments)]
    pub(crate) async fn open(
        endpoint: PathBuf,
        daemon_id: DaemonId,
        pane_id: PaneId,
        provider: String,
        session_id: String,
        cwd: PathBuf,
        settings: Value,
        env: Option<SessionEnvironment>,
        vendor_meta: Value,
    ) -> DaemonResult<Self> {
        let response = exchange(
            &endpoint,
            daemon_id,
            Request::OpenThinSession {
                pane_id,
                provider,
                session_id,
                cwd,
                settings,
                env,
                vendor_meta,
            },
        )
        .await?;
        match response {
            Response::ThinSession { .. } => Ok(Self::new(endpoint, daemon_id, pane_id)),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn attach(
        endpoint: PathBuf,
        daemon_id: DaemonId,
        pane_id: PaneId,
    ) -> DaemonResult<AttachedThinSession> {
        let (mut stream, status) = connect(&endpoint, daemon_id).await?;
        local_wire::write(&mut stream, &Request::AttachThinSession { pane_id }).await?;
        match local_wire::read(&mut stream).await? {
            Response::ThinSession { state } => {
                let client = Self::new(endpoint, daemon_id, pane_id);
                if let Some(child) = &state.child
                    && child.running
                    && let Some(pid) = child.pid
                {
                    client.provider_pid.store(pid, Ordering::Relaxed);
                }
                Ok(AttachedThinSession {
                    client,
                    state: *state,
                    host_generation: status.generation,
                })
            }
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    #[expect(clippy::too_many_arguments)]
    pub(crate) async fn update_meta(
        &self,
        session_id: Option<String>,
        settings: Option<Value>,
        vendor_meta: Option<Value>,
        busy: Option<bool>,
        process_id: Option<Uuid>,
        bootstrap_end_seq: Option<u64>,
        checkpoint_seq: Option<u64>,
    ) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::UpdateThinMeta {
                pane_id: self.pane_id,
                session_id,
                settings,
                vendor_meta,
                busy,
                process_id,
                bootstrap_end_seq,
                checkpoint_seq,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn spawn_child(
        &self,
        executable: PathBuf,
        args: Vec<String>,
        cwd: PathBuf,
        env: SessionEnvironment,
        temp_files: Vec<TempFileSpec>,
        frame_limit: usize,
    ) -> DaemonResult<SpawnedChild> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::SpawnChild {
                pane_id: self.pane_id,
                executable,
                args,
                cwd,
                env,
                temp_files,
                frame_limit,
            },
        )
        .await?
        {
            Response::ChildSpawned { process_id, pid } => {
                self.provider_pid.store(pid.unwrap_or(0), Ordering::Relaxed);
                Ok(SpawnedChild { process_id, pid })
            }
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn write_child(
        &self,
        process_id: Uuid,
        frame: Value,
        record_out: bool,
    ) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::WriteChild {
                pane_id: self.pane_id,
                process_id,
                frame,
                record_out,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn end_child_input(&self, process_id: Uuid) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::EndChildInput {
                pane_id: self.pane_id,
                process_id,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn stop_child(
        &self,
        process_id: Uuid,
        force: bool,
        drain_grace_ms: u64,
    ) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::StopChild {
                pane_id: self.pane_id,
                process_id,
                force,
                drain_grace_ms,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn stream_raw(&self, process_id: Uuid, after: u64) -> DaemonResult<RawStream> {
        let (mut stream, _) = connect(&self.endpoint, self.daemon_id).await?;
        local_wire::write(
            &mut stream,
            &Request::StreamRaw {
                pane_id: self.pane_id,
                process_id,
                after,
            },
        )
        .await?;
        match local_wire::read(&mut stream).await.map_err(no_answer)? {
            Response::RawStreaming {
                oldest,
                current,
                running,
            } => Ok(RawStream {
                stream,
                reader: local_wire::FrameReader::default(),
                oldest,
                current,
                running,
            }),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "Thin Agent Host did not begin raw stream",
            )),
        }
    }

    pub(crate) async fn close_session(&self) {
        super::close(&self.endpoint, self.daemon_id, self.pane_id).await;
    }

    pub(crate) async fn terminal_create(
        &self,
        request: Value,
        cwd: String,
        env: SessionEnvironment,
    ) -> DaemonResult<Value> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalCreate {
                pane_id: self.pane_id,
                request,
                cwd,
                env,
            },
        )
        .await?
        {
            Response::Value { value } => Ok(value),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_output(&self, terminal_id: String) -> DaemonResult<Value> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalOutput {
                pane_id: self.pane_id,
                terminal_id,
            },
        )
        .await?
        {
            Response::Value { value } => Ok(value),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_wait(&self, terminal_id: String) -> DaemonResult<Value> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalWait {
                pane_id: self.pane_id,
                terminal_id,
            },
        )
        .await?
        {
            Response::Value { value } => Ok(value),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_kill(&self, terminal_id: String) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalKill {
                pane_id: self.pane_id,
                terminal_id,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_release(&self, terminal_id: String) -> DaemonResult<()> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalRelease {
                pane_id: self.pane_id,
                terminal_id,
            },
        )
        .await?
        {
            Response::Ok => Ok(()),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_list(&self) -> DaemonResult<Vec<AgentBackgroundTask>> {
        match exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalList {
                pane_id: self.pane_id,
            },
        )
        .await?
        {
            Response::Value { value } => Ok(serde_json::from_value(value)?),
            Response::Error { message, code } => Err(host_refusal(message, code)),
            _ => Err(DaemonError::configuration(
                "unexpected Thin Agent Host response",
            )),
        }
    }

    pub(crate) async fn terminal_shutdown(&self) {
        let _ = exchange(
            &self.endpoint,
            self.daemon_id,
            Request::TerminalShutdown {
                pane_id: self.pane_id,
            },
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use tokio::io::AsyncWriteExt;

    use super::*;

    /// A Runtime races `next` against its own writes, so a read can stop partway through a frame.
    #[tokio::test]
    async fn a_read_cancelled_mid_frame_resumes_at_the_same_frame() {
        let (mut host, daemon) = tokio::io::duplex(1 << 20);
        let mut raw = RawStream {
            stream: Box::new(daemon),
            reader: local_wire::FrameReader::default(),
            oldest: 0,
            current: 0,
            running: true,
        };
        let frame = |sequence: u64, text: String, timestamp: &str| {
            let response = Response::RawFrame {
                sequence,
                event: RawEvent::In {
                    frame: json!({"type":"user","text":text}),
                },
                timestamp: timestamp.to_owned(),
            };
            let payload = serde_json::to_vec(&response).unwrap();
            let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
            bytes.extend(payload);
            bytes
        };
        let first = frame(1, "a".repeat(64 * 1024), "2026-12-01T00:00:01.000Z");
        let second = frame(2, "after".into(), "2026-12-01T00:00:02.000Z");

        host.write_all(&first[..first.len() / 2]).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), raw.next())
                .await
                .is_err(),
            "half a frame must not complete a read"
        );
        host.write_all(&first[first.len() / 2..]).await.unwrap();
        host.write_all(&second).await.unwrap();

        for (sequence, text, expected_ts) in [
            (1, "a".repeat(64 * 1024), "2026-12-01T00:00:01.000Z"),
            (2, "after".into(), "2026-12-01T00:00:02.000Z"),
        ] {
            let next = tokio::time::timeout(Duration::from_secs(5), raw.next())
                .await
                .expect("the stream lost its frame boundaries");
            let Some(RawRecord {
                sequence: read,
                event: RawEvent::In { frame },
                timestamp,
            }) = next.unwrap()
            else {
                panic!("expected a stdout frame");
            };
            assert_eq!(read, sequence);
            assert_eq!(frame["text"], text);
            assert_eq!(timestamp, expected_ts);
        }
    }
}
