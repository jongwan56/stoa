//! The direct Agent route: the Daemon's loopback listener and the route tickets it accepts.
use super::*;

impl Hub {
    pub async fn authorize_agent_route(
        &self,
        daemon: DaemonId,
        ticket_hash: String,
        expires_at: u64,
        origin: String,
    ) -> Option<u16> {
        let connection = self.ready_daemon(daemon).await?;
        let port = connection.control.capabilities.agent_direct?;
        let request_id = Uuid::now_v7();
        let answer = connection
            .request(
                &self.agent_route_answers,
                request_id,
                |waiting| waiting.len() < 128,
                std::time::Duration::from_secs(3),
                DaemonServerMessage::AuthorizeAgentRoute {
                    request_id,
                    ticket_hash,
                    expires_at,
                    origin,
                },
            )
            .await;
        (answer == Ok(true)).then_some(port)
    }

    pub async fn complete_agent_route(&self, daemon: DaemonId, request: Uuid, accepted: bool) {
        answer_request(&self.agent_route_answers, daemon, request, accepted).await;
    }
}
