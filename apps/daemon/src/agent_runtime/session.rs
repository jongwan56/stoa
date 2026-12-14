//! Provider sessions that speak the Agent Host's command and snapshot contract.
#[cfg(any(test, feature = "test-support"))]
use crate::error::DaemonError;
use crate::error::DaemonResult;
use serde_json::Value;
#[cfg(any(test, feature = "test-support"))]
use serde_json::json;
#[cfg(any(test, feature = "test-support"))]
use stoa_domain::PaneId;

#[derive(Clone)]
pub(crate) enum LocalSession {
    #[cfg(any(test, feature = "test-support"))]
    Embedded {
        runtime: crate::agent_fixture::ProviderFixture,
        pane_id: PaneId,
        /// Kept by the fixture Agent Host while a Daemon session follows the Pane.
        _following: Option<std::sync::Arc<dyn std::any::Any + Send + Sync>>,
    },
    Native(NativeSession),
}

#[derive(Clone)]
pub(crate) enum NativeSession {
    Codex(super::codex_live::CodexLive),
    Claude(super::claude_live::ClaudeLive),
    Acp(super::acp_live::AcpLive),
}

impl NativeSession {
    pub(super) async fn call(&self, method: &str, args: Value) -> DaemonResult<Value> {
        match self {
            Self::Codex(session) => session.call(method, args).await,
            Self::Claude(session) => session.call(method, args).await,
            Self::Acp(session) => session.call(method, args).await,
        }
    }

    async fn close(&self) {
        match self {
            Self::Codex(session) => session.close().await,
            Self::Claude(session) => session.close().await,
            Self::Acp(session) => session.close().await,
        }
    }
}

impl LocalSession {
    pub async fn call(&self, method: &str, args: Value) -> DaemonResult<Value> {
        match self {
            #[cfg(any(test, feature = "test-support"))]
            Self::Embedded {
                runtime, pane_id, ..
            } => Self::call_embedded(runtime, *pane_id, method, args).await,
            Self::Native(session) => {
                if method == "protocol" {
                    super::native_protocol::call(session, &args[0]).await
                } else {
                    session.call(method, args).await
                }
            }
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    async fn call_embedded(
        runtime: &crate::agent_fixture::ProviderFixture,
        pane_id: PaneId,
        method: &str,
        args: Value,
    ) -> DaemonResult<Value> {
        // Catalog discovery takes a provider configuration, not a session ID.
        let mut values = if method == "catalog" {
            Vec::new()
        } else {
            vec![json!(pane_id)]
        };
        values.extend(
            args.as_array()
                .ok_or_else(|| DaemonError::configuration("Invalid provider command arguments"))?
                .iter()
                .cloned(),
        );
        runtime.request(method, Value::Array(values)).await
    }

    pub async fn close(&self) {
        match self {
            // The fixture Agent Host closes the script's session with the Host's.
            #[cfg(any(test, feature = "test-support"))]
            Self::Embedded { .. } => {}
            Self::Native(session) => session.close().await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_preserves_provider_config_while_session_commands_keep_pane_id() {
        for provider in ["claude", "copilot"] {
            let pane_id = PaneId::new();
            let config = json!({"provider":provider,"cwd":"/workspace"});
            let expected = config.clone();
            let runtime =
                crate::agent_fixture::ProviderFixture::fixture_handler(move |method, args| {
                    match method {
                        "catalog" => {
                            assert_eq!(args, json!([expected]));
                            json!({"models":[{"id":"model"}],"modes":[]})
                        }
                        "configure" => {
                            assert_eq!(args, json!([pane_id,{"model":"model"}]));
                            json!({"configured":true})
                        }
                        _ => panic!("unexpected request"),
                    }
                });
            let session = LocalSession::Embedded {
                runtime,
                pane_id,
                _following: None,
            };
            let catalog = session.call("catalog", json!([config])).await.unwrap();
            assert_eq!(catalog["models"][0]["id"], "model");
            assert_eq!(
                session
                    .call("configure", json!([{"model":"model"}]))
                    .await
                    .unwrap(),
                json!({"configured":true})
            );
        }
    }
}
