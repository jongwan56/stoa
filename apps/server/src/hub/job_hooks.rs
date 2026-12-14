use std::collections::BTreeMap;

use super::*;

/// The HTTP response a Daemon returned for a `JobHook` delivery.
#[derive(Clone, Debug, PartialEq)]
pub struct JobHookDelivery {
    pub status: u16,
    pub body: serde_json::Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobHookFailure {
    Unavailable,
    Busy,
    Disconnected,
    TimedOut,
}

const MAX_IN_FLIGHT_PER_DAEMON: usize = 32;
const MAX_IN_FLIGHT_TOTAL: usize = 256;
const HOOK_DELIVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

impl Hub {
    pub async fn deliver_job_hook(
        &self,
        daemon: DaemonId,
        hook_id: String,
        method: String,
        headers: BTreeMap<String, String>,
        body_base64: String,
        url: String,
    ) -> Result<JobHookDelivery, JobHookFailure> {
        let Some(connection) = self.ready_daemon(daemon).await else {
            return Err(JobHookFailure::Unavailable);
        };
        let request_id = Uuid::now_v7();
        connection
            .request(
                &self.job_hook_results,
                request_id,
                |waiting| {
                    waiting.len() < MAX_IN_FLIGHT_TOTAL
                        && waiting.keys().filter(|(id, _)| *id == daemon).count()
                            < MAX_IN_FLIGHT_PER_DAEMON
                },
                HOOK_DELIVERY_TIMEOUT,
                DaemonServerMessage::JobHook {
                    request_id,
                    hook_id,
                    method,
                    headers,
                    body_base64,
                    url,
                },
            )
            .await
            .map_err(|failure| match failure {
                RequestFailure::Busy => JobHookFailure::Busy,
                RequestFailure::Disconnected => JobHookFailure::Disconnected,
                RequestFailure::TimedOut => JobHookFailure::TimedOut,
            })
    }

    pub async fn resolve_job_hook(
        &self,
        daemon: DaemonId,
        request_id: Uuid,
        delivery: JobHookDelivery,
    ) {
        answer_request(&self.job_hook_results, daemon, request_id, delivery).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn job_hook_needs_a_ready_daemon_allows_concurrent_deliveries_and_correlates_it() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon = DaemonId::new();
        assert_eq!(
            hub.deliver_job_hook(
                daemon,
                "hook-1".into(),
                "POST".into(),
                BTreeMap::new(),
                String::new(),
                "https://stoa.example/api/hooks/x/hook-1".into(),
            )
            .await,
            Err(JobHookFailure::Unavailable)
        );
        let (_, mut commands, _) = hub
            .register_daemon_control(
                daemon,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        assert_eq!(
            hub.deliver_job_hook(
                daemon,
                "hook-1".into(),
                "POST".into(),
                BTreeMap::new(),
                String::new(),
                "https://stoa.example/api/hooks/x/hook-1".into(),
            )
            .await,
            Err(JobHookFailure::Unavailable)
        );
        assert!(commands.try_recv().is_err());

        let (_, mut commands, _) = hub
            .register_daemon_control_with(
                daemon,
                Uuid::now_v7(),
                DaemonConnectionStatus::Online,
                DaemonCapabilities::default(),
            )
            .await;

        let hub_a = hub.clone();
        let task_a = tokio::spawn(async move {
            hub_a
                .deliver_job_hook(
                    daemon,
                    "hook-a".into(),
                    "POST".into(),
                    BTreeMap::from([("content-type".into(), "application/json".into())]),
                    "e30=".into(),
                    "https://stoa.example/api/hooks/x/hook-a".into(),
                )
                .await
        });
        let hub_b = hub.clone();
        let task_b = tokio::spawn(async move {
            hub_b
                .deliver_job_hook(
                    daemon,
                    "hook-b".into(),
                    "POST".into(),
                    BTreeMap::new(),
                    String::new(),
                    "https://stoa.example/api/hooks/x/hook-b".into(),
                )
                .await
        });

        let mut requests = Vec::new();
        for _ in 0..2 {
            let Some(DaemonServerMessage::JobHook {
                request_id,
                hook_id,
                ..
            }) = commands.recv().await
            else {
                panic!("missing job hook command");
            };
            requests.push((request_id, hook_id));
        }

        // Wrong daemon cannot answer a request.
        hub.resolve_job_hook(
            DaemonId::new(),
            requests[0].0,
            JobHookDelivery {
                status: 202,
                body: serde_json::json!({"accepted": true}),
            },
        )
        .await;
        assert!(!task_a.is_finished() && !task_b.is_finished());

        for (request_id, hook_id) in requests {
            hub.resolve_job_hook(
                daemon,
                request_id,
                JobHookDelivery {
                    status: 202,
                    body: serde_json::json!({"hook": hook_id}),
                },
            )
            .await;
        }
        let res_a = task_a.await.unwrap().unwrap();
        let res_b = task_b.await.unwrap().unwrap();
        assert_eq!(res_a.status, 202);
        assert_eq!(res_a.body["hook"], "hook-a");
        assert_eq!(res_b.status, 202);
        assert_eq!(res_b.body["hook"], "hook-b");
        assert!(hub.job_hook_results.read().await.is_empty());
    }
}
