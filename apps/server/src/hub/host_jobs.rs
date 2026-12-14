use super::*;
use stoa_protocol::{DaemonHostJobsSummary, HostJobsSummary};

impl Hub {
    /// The job summary each Host last reported. Kept while a Host is offline (with `running`
    /// cleared on disconnect) so the UI knows whether the Host supports jobs.
    pub async fn host_jobs_summaries(&self) -> Vec<DaemonHostJobsSummary> {
        let mut entries = self
            .host_jobs_summaries
            .read()
            .await
            .iter()
            .map(|(daemon_id, summary)| DaemonHostJobsSummary {
                daemon_id: *daemon_id,
                summary: summary.clone(),
            })
            .collect::<Vec<_>>();
        entries.sort_unstable_by_key(|entry| entry.daemon_id);
        entries
    }

    /// Keeps a Daemon's job summary when it comes from its current control connection.
    pub async fn set_host_jobs_summary(
        &self,
        daemon_id: DaemonId,
        registration: Uuid,
        summary: HostJobsSummary,
    ) {
        let mut current = self.host_jobs_summaries.write().await;
        let controls = self.daemon_controls.read().await;
        if controls
            .get(&daemon_id)
            .is_none_or(|control| control.registration != registration)
        {
            return;
        }
        if current.get(&daemon_id) == Some(&summary) {
            return;
        }
        current.insert(daemon_id, summary.clone());
        self.send(ServerMessage::HostJobsSummary { daemon_id, summary });
    }

    /// Clears any in-flight `running` indicator when the Host disconnects so clients never see a
    /// stale spinner for an offline Host.
    pub(super) async fn clear_host_jobs_running(&self, daemon_id: DaemonId) {
        let mut current = self.host_jobs_summaries.write().await;
        if let Some(summary) = current.get_mut(&daemon_id)
            && summary.running > 0
        {
            summary.running = 0;
            let updated = summary.clone();
            self.send(ServerMessage::HostJobsSummary {
                daemon_id,
                summary: updated,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_summary(running: u32) -> HostJobsSummary {
        HostJobsSummary {
            total: 2,
            enabled: 1,
            running,
            failed: 0,
            invalid: 0,
        }
    }

    #[tokio::test]
    async fn host_jobs_summary_follows_the_current_connection() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon = DaemonId::new();
        let mut messages = hub.subscribe();
        let (registration, _commands, _) = hub
            .register_daemon_control(
                daemon,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        assert!(matches!(
            messages.try_recv().unwrap(),
            ServerMessage::VersionsChanged { daemon_id: Some(id) } if id == daemon
        ));

        // Stale registration is ignored.
        hub.set_host_jobs_summary(daemon, Uuid::now_v7(), sample_summary(1))
            .await;
        assert!(hub.host_jobs_summaries().await.is_empty());

        hub.set_host_jobs_summary(daemon, registration, sample_summary(1))
            .await;
        assert_eq!(
            hub.host_jobs_summaries().await[0].summary,
            sample_summary(1)
        );
        assert!(matches!(
            messages.try_recv().unwrap(),
            ServerMessage::HostJobsSummary { daemon_id, summary }
                if daemon_id == daemon && summary.running == 1
        ));

        // Duplicate summary is not rebroadcast.
        hub.set_host_jobs_summary(daemon, registration, sample_summary(1))
            .await;
        assert!(messages.try_recv().is_err());

        // Disconnecting clears running count.
        hub.clear_host_jobs_running(daemon).await;
        assert_eq!(hub.host_jobs_summaries().await[0].summary.running, 0);
        assert!(matches!(
            messages.try_recv().unwrap(),
            ServerMessage::HostJobsSummary { daemon_id, summary }
                if daemon_id == daemon && summary.running == 0
        ));

        hub.forget_daemon(daemon).await;
        assert!(hub.host_jobs_summaries().await.is_empty());
    }
}
