//! Small metadata requests through the bundled provider.
//! Provider configuration and credentials remain owned by Codex.
use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};

use crate::{error::DaemonError, runtime::unix_time};

pub mod schedule;
use schedule::{Observation, Scheduler};
use std::collections::{BTreeMap, BTreeSet};
use stoa_domain::{DaemonId, PaneContent};
use stoa_protocol::MetadataWork;
use uuid::Uuid;

fn unavailable(message: &str) -> DaemonError {
    DaemonError::configuration(message)
}

async fn workloads(
    state_dir: &std::path::Path,
    daemon: DaemonId,
) -> Option<BTreeMap<stoa_domain::PaneId, Vec<String>>> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut stream = crate::terminal_host::connect(state_dir, daemon).await?;
        crate::local_wire::write(
            &mut stream,
            &crate::terminal_host::Request::IdentityWorkloads,
        )
        .await?;
        match crate::local_wire::read(&mut stream).await? {
            crate::terminal_host::Response::IdentityWorkloads { workloads } => Ok(workloads),
            _ => Err(unavailable("metadata: terminal workloads unavailable")),
        }
    })
    .await
    .ok()
    .and_then(Result::ok)
}

async fn observations(
    source: &MetadataWork,
    agents: &crate::agent::AgentManager,
    workloads: Option<&BTreeMap<stoa_domain::PaneId, Vec<String>>>,
) -> BTreeMap<Uuid, Observation> {
    let mut result = BTreeMap::new();
    for tab in &source.tabs {
        for pane in tab.panes.values() {
            let observation = match &pane.content {
                PaneContent::Git { .. } | PaneContent::Browser { .. } | PaneContent::Work { .. } => None,
                PaneContent::Terminal => workloads.map(|values| {
                    let commands = values.get(&pane.id);
                    Observation { facts:json!({"runningExecutables":commands}),meaningful:commands.is_some(),completed:false }
                }),
                PaneContent::RootAgent { .. } => agents.identity_facts(pane.id).await.map(|facts| {
                    let completed = !facts["latestAnswer"].is_null();
                    Observation {facts,meaningful:true,completed}
                }),
                PaneContent::SubagentProjection {parent_pane_id,provider_subagent_id,..} =>
                    agents.subagent_identity_facts(*parent_pane_id,provider_subagent_id).await.map(|value| {
                        let completed = value["status"] == "completed" || value["status"] == "failed";
                        // Activity/status alone must not regenerate identity.
                        let facts = json!({"task":schedule::clip(value["name"].as_str().unwrap_or(""),120),
                            "outcome":if completed {value["summary"].as_str().map(|s|schedule::clip(s,450))} else {None}});
                        Observation {facts,meaningful:true,completed}
                    }),
            };
            if let Some(observation) = observation {
                result.insert(pane.id.as_uuid(), observation);
            }
        }
    }
    result
}

fn guard(facts: &Value) -> Value {
    let mut value = facts.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("outcome");
    }
    value
}

/// What clears every generated title and description of `work`, per Workspace that has any, so
/// Panes show their agent's own title or their default and Workspaces and Tabs their default names.
fn clears(work: &[MetadataWork]) -> Vec<stoa_protocol::MetadataResult> {
    work.iter()
        .flat_map(|source| {
            let identities: Vec<_> = source
                .identities
                .iter()
                .filter(|identity| {
                    [&identity.title, &identity.description]
                        .into_iter()
                        .any(|text| text.as_deref().is_some_and(|text| !text.trim().is_empty()))
                })
                .map(|identity| stoa_protocol::GeneratedIdentity::cleared(identity.id))
                .collect();
            let mut source = source.clone();
            source.identities.clear();
            identities
                .chunks(MAX_RESULT_IDENTITIES)
                .map(|identities| stoa_protocol::MetadataResult {
                    source: source.clone(),
                    identities: identities.to_vec(),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The most identities the Server takes in one result.
const MAX_RESULT_IDENTITIES: usize = 500;

/// Clears what was generated in `work`; whether anything was cleared.
async fn clear_generated(
    api: &crate::api::ServerApi,
    daemon: DaemonId,
    credential: &str,
    work: &[MetadataWork],
    agents: &crate::agent::AgentManager,
) -> bool {
    let mut cleared = false;
    for result in clears(work) {
        match publish(api, daemon, credential, agents, &result).await {
            Ok(_) => cleared = true,
            Err(error) => tracing::warn!(%error, "generated titles were not cleared"),
        }
    }
    cleared
}

async fn publish(
    api: &crate::api::ServerApi,
    daemon: DaemonId,
    credential: &str,
    agents: &crate::agent::AgentManager,
    result: &stoa_protocol::MetadataResult,
) -> crate::error::DaemonResult<()> {
    let (generation, root) = agents
        .relay_key()
        .active
        .ok_or_else(|| DaemonError::configuration("Host key unavailable for generated title"))?;
    let seal = |purpose: &str, value: &str| {
        crate::e2e::seal_value(&root, daemon, generation, purpose, &value.trim())
            .map_err(|error| DaemonError::configuration(error.to_string()))
    };
    let identities = result
        .identities
        .iter()
        .map(|identity| {
            if !identity.valid() {
                return Err(DaemonError::configuration("invalid generated title"));
            }
            let (title, description) = if identity.is_cleared() {
                (None, None)
            } else {
                (
                    Some(seal("identity.aiTitle", &identity.title)?),
                    Some(seal("identity.aiDescription", &identity.description)?),
                )
            };
            Ok(stoa_protocol::GeneratedIdentityWrite {
                id: identity.id,
                title,
                description,
            })
        })
        .collect::<crate::error::DaemonResult<_>>()?;
    api.complete_metadata(
        daemon,
        credential,
        &stoa_protocol::MetadataWrite {
            workspace: result.source.workspace.id,
            workspace_revision: result.source.workspace.revision,
            tabs: result
                .source
                .tabs
                .iter()
                .map(|tab| (tab.id, tab.revision))
                .collect(),
            identities,
        },
    )
    .await
}

pub fn spawn_worker(
    api: crate::api::ServerApi,
    daemon: DaemonId,
    credential: String,
    state_dir: PathBuf,
    agents: std::sync::Arc<crate::agent::AgentManager>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let cache_path = state_dir.join("identity-cache-v2.json");
        let mut scheduler = Scheduler::default();
        if let Ok(bytes) = tokio::fs::read(&cache_path).await
            && bytes.len() <= 4 * 1024 * 1024
        {
            scheduler.cache = serde_json::from_slice(&bytes).unwrap_or_default();
        }
        let mut interval = tokio::time::interval(Duration::from_secs(schedule::POLL_SECONDS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut work = Vec::new();
        let mut next_snapshot = 0;
        let mut next_workloads = 0;
        let mut terminal_workloads = None;
        let mut titles_error = None;
        loop {
            interval.tick().await;
            let tick = unix_time();
            let titles = match crate::agent_runtime::registry::titles(&state_dir).await {
                Ok(titles) => {
                    titles_error = None;
                    titles
                }
                Err(error) => {
                    let error = error.to_string();
                    if titles_error.as_ref() != Some(&error) {
                        tracing::warn!(%error, "metadata generation has no title setting");
                        titles_error = Some(error);
                    }
                    continue;
                }
            };
            if tick >= next_snapshot {
                next_snapshot = tick + 6;
                match api.metadata_work(daemon, &credential).await {
                    Ok(snapshot) => {
                        let opened = snapshot
                            .into_iter()
                            .map(|stored| {
                                Ok(MetadataWork {
                                    workspace: agents.open_workspace(stored.workspace)?,
                                    tabs: stored
                                        .tabs
                                        .into_iter()
                                        .map(|tab| agents.open_tab(tab))
                                        .collect::<crate::error::DaemonResult<_>>()?,
                                    identities: stored
                                        .identities
                                        .into_iter()
                                        .map(|identity| agents.open_identity(identity))
                                        .collect::<crate::error::DaemonResult<_>>()?,
                                })
                            })
                            .collect::<crate::error::DaemonResult<Vec<_>>>();
                        let Ok(opened) = opened else {
                            work.clear();
                            continue;
                        };
                        work = opened;
                        scheduler.prune(&work);
                        agents.share_pane_titles(&work).await;
                    }
                    Err(_) => {
                        work.clear();
                        continue;
                    }
                }
            }
            if work.is_empty() {
                continue;
            }
            if !titles.enabled {
                // What was generated goes, so turning titles on again names everything anew.
                if !scheduler.cache.is_empty() {
                    scheduler = Scheduler::default();
                    if let Err(error) = crate::files::atomic_write(&cache_path, b"{}", true) {
                        tracing::warn!(%error, "metadata fingerprint cache write failed");
                    }
                }
                if clear_generated(&api, daemon, &credential, &work, &agents).await {
                    next_snapshot = 0;
                    work.clear();
                }
                continue;
            }
            if tick >= next_workloads
                && work.iter().any(|source| {
                    source.tabs.iter().any(|tab| {
                        tab.panes
                            .values()
                            .any(|pane| matches!(pane.content, PaneContent::Terminal))
                    })
                })
            {
                next_workloads = tick + 10;
                terminal_workloads = workloads(&state_dir, daemon).await;
            }
            // Observe every workspace before choosing a job. Old/recovering Panes
            // and a failed workspace cannot block a different ready task.
            let mut plans = Vec::new();
            for source in &work {
                let observed = observations(source, &agents, terminal_workloads.as_ref()).await;
                if let Some(plan) = scheduler.plan(source, &observed, tick) {
                    let oldest = plan
                        .targets
                        .iter()
                        .filter_map(|id| scheduler.cache.get(id).map(|c| c.generated_at))
                        .min()
                        .unwrap_or(0);
                    plans.push((oldest, source.clone(), observed, plan));
                }
            }
            plans.sort_by_key(|(oldest, _, _, _)| *oldest);
            // A plan without targets only clears defaults and needs no model.
            let calls: Vec<_> = if plans
                .first()
                .is_some_and(|(_, _, _, plan)| plan.targets.is_empty())
            {
                let (_, source, observed, plan) = plans.swap_remove(0);
                let identities = Some(plan.defaults.clone());
                vec![(source, observed, plan, identities)]
            } else {
                let plans: Vec<_> = plans
                    .into_iter()
                    .filter(|(_, _, _, plan)| !plan.targets.is_empty())
                    .collect();
                if plans.is_empty() {
                    continue;
                }
                let batch = schedule::Batch::new(plans.iter().map(|(_, _, _, plan)| plan));
                let facts = batch.facts();
                scheduler.last_request = tick;
                tracing::info!(
                    workspaces = batch.plans().count(),
                    targets = facts["targets"].as_array().map_or(0, Vec::len),
                    input_bytes = facts.to_string().len(),
                    "metadata generation started"
                );
                let answers = match agents
                    .generate_metadata(&facts, batch.schema(), &titles)
                    .await
                {
                    Ok(value) => batch.split(&value),
                    Err(error) => {
                        tracing::warn!(target: "stoa_local::process", %error,"metadata generation failed");
                        batch.plans().map(|_| None).collect()
                    }
                };
                let taken = batch.taken().to_vec();
                drop(batch);
                let mut answers = answers.into_iter();
                plans
                    .into_iter()
                    .enumerate()
                    .filter(|(index, _)| taken.contains(index))
                    .map(|(_, (_, source, observed, plan))| {
                        (source, observed, plan, answers.next().flatten())
                    })
                    .collect()
            };
            for (mut source, observed, plan, identities) in calls {
                let Some(mut identities) = identities else {
                    scheduler.fail(plan.workspace, unix_time());
                    continue;
                };
                let has_terminal = source.tabs.iter().any(|tab| {
                    tab.panes.values().any(|pane| {
                        matches!(pane.content, PaneContent::Terminal)
                            && plan.keys.contains_key(&pane.id.as_uuid())
                    })
                });
                if has_terminal {
                    terminal_workloads = workloads(&state_dir, daemon).await;
                }
                let latest = observations(&source, &agents, terminal_workloads.as_ref()).await;
                let mut stale = BTreeSet::new();
                for tab in &source.tabs {
                    for pane in tab.panes.values() {
                        let id = pane.id.as_uuid();
                        if plan.keys.contains_key(&id)
                            && observed.get(&id).map(|o| guard(&o.facts))
                                != latest.get(&id).map(|o| guard(&o.facts))
                        {
                            stale.extend([id, tab.id.as_uuid(), source.workspace.id.as_uuid()]);
                        }
                    }
                }
                identities.retain(|identity| !stale.contains(&identity.id));
                if identities.is_empty() {
                    continue;
                }
                source.identities.clear(); // Response context is not needed for the write.
                if publish(
                    &api,
                    daemon,
                    &credential,
                    &agents,
                    &stoa_protocol::MetadataResult {
                        source,
                        identities: identities.clone(),
                    },
                )
                .await
                .is_ok()
                {
                    scheduler.applied(&plan, &identities, unix_time());
                    if let Ok(bytes) = serde_json::to_vec(&scheduler.cache)
                        && let Err(error) = crate::files::atomic_write(&cache_path, &bytes, true)
                    {
                        tracing::warn!(%error,"metadata fingerprint cache write failed");
                    }
                    next_snapshot = 0;
                } else {
                    scheduler.fail(plan.workspace, unix_time());
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::{Name, Tab, TabId, Workspace, WorkspaceId};
    use stoa_protocol::IdentityView;
    use uuid::Uuid;

    #[test]
    fn titles_off_clears_only_what_was_generated() {
        let workspace_id = WorkspaceId::new();
        let pane = stoa_domain::PaneId::new();
        let tab = Tab::new_root_agent(
            TabId::new(),
            workspace_id,
            pane,
            Name::new("Terminal").unwrap(),
            "codex",
            "thread".into(),
        );
        let identity = |id, title: Option<&str>, description: Option<&str>| IdentityView {
            id,
            title: title.map(str::to_owned),
            description: description.map(str::to_owned),
            manual_title: Some("사람이 붙인 이름".into()),
            native_title: Some("agent".into()),
            native_title_named: false,
            revision: 1,
        };
        let workspace = Workspace::new(
            workspace_id,
            DaemonId::new(),
            Name::new("Workspace 1").unwrap(),
            tab.id,
        );
        let named = MetadataWork {
            identities: vec![
                identity(workspace_id.as_uuid(), Some("Stoa"), Some("")),
                identity(tab.id.as_uuid(), None, None),
                identity(pane.as_uuid(), None, Some("설명")),
            ],
            workspace: workspace.clone(),
            tabs: vec![tab.clone()],
        };
        let plain = MetadataWork {
            identities: vec![identity(pane.as_uuid(), Some(" "), None)],
            workspace,
            tabs: vec![tab],
        };
        let results = clears(&[named, plain]);
        assert_eq!(results.len(), 1);
        assert_eq!(
            results[0].identities,
            [
                stoa_protocol::GeneratedIdentity::cleared(workspace_id.as_uuid()),
                stoa_protocol::GeneratedIdentity::cleared(pane.as_uuid()),
            ]
        );
        assert!(results[0].source.identities.is_empty());

        // The Server takes 500 identities a result, so more go in several.
        let many = MetadataWork {
            identities: (0..501)
                .map(|index| identity(Uuid::from_u128(index), Some("제목"), None))
                .collect(),
            ..results[0].source.clone()
        };
        let sizes: Vec<_> = clears(&[many])
            .iter()
            .map(|result| result.identities.len())
            .collect();
        assert_eq!(sizes, [500, 1]);
    }
}
