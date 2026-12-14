use super::*;
use stoa_protocol::{PreviewStateAction, PreviewStateResponse};

impl Hub {
    /// Reads or changes the preview state the Daemon keeps for one person.
    pub(crate) async fn preview_state(
        &self,
        daemon: DaemonId,
        bundle_id: Uuid,
        action: PreviewStateAction,
    ) -> Result<PreviewStateResponse, String> {
        let connection = self
            .ready_daemon(daemon)
            .await
            .ok_or_else(|| stoa_text::text!("server.previews.state.reconnecting"))?;
        let request_id = Uuid::now_v7();
        connection
            .request(
                &self.preview_state_results,
                request_id,
                |waiting| {
                    waiting.len() < 64
                        && waiting.keys().filter(|(id, _)| *id == daemon).count() < 12
                },
                std::time::Duration::from_secs(5),
                DaemonServerMessage::PreviewState {
                    request_id,
                    bundle_id,
                    action,
                },
            )
            .await
            .map_err(|_| stoa_text::text!("server.previews.state.unreachable"))?
            .ok_or_else(|| stoa_text::text!("server.previews.state.failed"))
    }

    pub(crate) async fn resolve_preview_state(
        &self,
        daemon: DaemonId,
        request_id: Uuid,
        response: Option<PreviewStateResponse>,
    ) {
        answer_request(&self.preview_state_results, daemon, request_id, response).await;
    }
}
