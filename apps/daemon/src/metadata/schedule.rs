//! Pure scheduling and bounded incremental prompts. Times are epoch seconds so
//! successful fingerprints survive a Daemon restart without persisting activity.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use stoa_protocol::{GeneratedIdentity, MetadataWork};
use uuid::Uuid;

pub const POLL_SECONDS: u64 = 2;
pub const REQUEST_GAP: u64 = 10;
pub const INPUT_LIMIT: usize = 24 * 1024;
const SETTLE: u64 = 2;
/// How long a change that did not end a turn (a new request, a Terminal's workload) waits before
/// it renames an item: long work gets a title for what it is doing, short turns wait for their end.
const RUNNING_REFRESH: u64 = 120;
/// Panes one call names. A call's fixed cost dwarfs one Pane's facts, so Panes that changed together
/// share it.
pub const MAX_PANES: usize = 6;
/// Items one call names when it joins Workspaces. A call answers in about two seconds per item and
/// must finish in a minute; Workspaces renamed only for a structure change carry no Pane, so Panes
/// alone do not bound a call.
const MAX_TARGETS: usize = 12;
const REQUEST_CHARS: usize = 300;
const RECENT_REQUESTS: usize = 4;
const ANSWER_HEAD: usize = 400;
const ANSWER_TAIL: usize = 300;

pub fn clip(text: &str, chars: usize) -> String {
    text.chars()
        .take(chars)
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect()
}
pub fn fingerprint(value: &impl Serialize) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(serde_json::to_vec(value).unwrap_or_default())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
/// What an agent Pane is doing, for its title: the first request as background, the latest
/// requests after it (newest last), and the answer to the latest one once its turn ended. A long
/// answer keeps its start and its end, where agents usually say where the work stands.
pub fn agent_facts(requests: &[&str], answer: Option<&str>) -> Value {
    let recent = &requests[requests
        .len()
        .saturating_sub(RECENT_REQUESTS)
        .max(1)
        .min(requests.len())..];
    let answer = answer.map(|text| {
        let chars = text.chars().count();
        if chars <= ANSWER_HEAD + ANSWER_TAIL {
            clip(text, chars)
        } else {
            let tail: String = text.chars().skip(chars - ANSWER_TAIL).collect();
            format!("{} … {}", clip(text, ANSWER_HEAD), clip(&tail, ANSWER_TAIL))
        }
    });
    json!({"firstRequest":requests.first().map(|text| clip(text,REQUEST_CHARS)),
        "recentRequests":recent.iter().map(|text| clip(text,REQUEST_CHARS)).collect::<Vec<_>>(),
        "latestAnswer":answer})
}

/// A title that names nothing: none at all, or an item's default name.
pub(crate) fn placeholder_title(title: &str) -> bool {
    let title = title.trim();
    matches!(
        title,
        "" | "Workspace" | "Terminal" | "Agent" | "Codex" | "Subagent"
    ) || title.strip_prefix("Workspace ").is_some_and(|number| {
        !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
    })
}

#[derive(Clone, Debug)]
pub struct Observation {
    pub facts: Value,
    pub meaningful: bool,
    pub completed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Cached {
    pub key: String,
    pub generated_at: u64,
    pub identity: GeneratedIdentity,
}

#[derive(Default)]
pub struct Scheduler {
    pub cache: BTreeMap<Uuid, Cached>,
    pending: BTreeMap<Uuid, (String, u64)>,
    retry: BTreeMap<Uuid, (u64, u32)>,
    pub last_request: u64,
}

#[derive(Clone)]
struct Node {
    id: Uuid,
    parent: Option<Uuid>,
    kind: &'static str,
    key: String,
    observation: Option<Observation>,
    children: Vec<Uuid>,
    current: Option<GeneratedIdentity>,
}

impl Node {
    fn idle(&self) -> bool {
        self.observation.as_ref().is_some_and(|o| !o.meaningful)
    }

    fn needs_title(&self) -> bool {
        self.observation.as_ref().is_some_and(|o| o.meaningful)
            && self
                .current
                .as_ref()
                .is_none_or(|identity| placeholder_title(&identity.title))
    }
}

pub struct Plan {
    pub workspace: Uuid,
    pub keys: BTreeMap<Uuid, String>,
    pub targets: Vec<Uuid>,
    pub facts: Value,
    pub defaults: Vec<GeneratedIdentity>,
    /// The one-Pane Tab of each Pane here that has one, and the name a person gave that Pane: the
    /// Tab takes what the Pane gets.
    pub follows: BTreeMap<Uuid, (Uuid, Option<String>)>,
}

impl Plan {
    /// How many of the targets are Panes.
    pub fn panes(&self) -> usize {
        self.facts["targets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|target| target["kind"] == "pane")
            .count()
    }
    pub fn decode(&self, value: Value) -> Option<Vec<GeneratedIdentity>> {
        let values = value["identities"].as_array()?;
        if values.len() != self.targets.len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut identities = Vec::new();
        for value in values {
            let index: usize = value["id"].as_str()?.parse().ok()?;
            let id = *self.targets.get(index)?;
            if !seen.insert(id) {
                return None;
            }
            let identity = GeneratedIdentity {
                id,
                title: value["title"].as_str()?.trim().into(),
                description: value["description"].as_str()?.trim().into(),
            };
            if !identity.valid() || placeholder_title(&identity.title) {
                return None;
            }
            identities.push(identity);
        }
        let copies = self.copies(&identities);
        identities.extend(copies);
        identities.splice(0..0, self.defaults.iter().cloned());
        Some(identities)
    }

    /// What the one-Pane Tabs of `identities`' Panes take from them.
    fn copies(&self, identities: &[GeneratedIdentity]) -> Vec<GeneratedIdentity> {
        identities
            .iter()
            .filter_map(|identity| {
                let (tab, named) = self.follows.get(&identity.id)?;
                Some(GeneratedIdentity {
                    id: *tab,
                    title: named.clone().unwrap_or_else(|| identity.title.clone()),
                    description: identity.description.clone(),
                })
            })
            .collect()
    }
}

/// Plans from several Workspaces that share one model call. Their targets are numbered one after
/// another, so a Pane's reference to its Tab still points at that Tab.
pub struct Batch<'a> {
    plans: Vec<(&'a Plan, usize)>,
    taken: Vec<usize>,
    total: usize,
}

impl<'a> Batch<'a> {
    /// Takes `plans` in order while they fit one call: at most [`MAX_PANES`] Panes,
    /// [`MAX_TARGETS`] items and twice one plan's input limit. The first plan always goes.
    pub fn new<I: IntoIterator<Item = &'a Plan>>(plans: I) -> Self {
        let mut batch = Self {
            plans: Vec::new(),
            taken: Vec::new(),
            total: 0,
        };
        let (mut panes, mut bytes) = (0, 0);
        let mut taken_targets = 0;
        for (index, plan) in plans.into_iter().enumerate() {
            let plan_panes = plan.panes();
            let plan_bytes = plan.facts.to_string().len();
            if !batch.plans.is_empty()
                && (panes + plan_panes > MAX_PANES
                    || taken_targets + plan.targets.len() > MAX_TARGETS
                    || bytes + plan_bytes > 2 * INPUT_LIMIT)
            {
                continue;
            }
            panes += plan_panes;
            bytes += plan_bytes;
            taken_targets += plan.targets.len();
            batch.plans.push((plan, batch.total));
            batch.taken.push(index);
            batch.total += plan.targets.len();
        }
        batch
    }

    pub fn plans(&self) -> impl Iterator<Item = &'a Plan> + '_ {
        self.plans.iter().map(|(plan, _)| *plan)
    }

    /// The positions, among the plans offered, of the plans the call takes.
    pub fn taken(&self) -> &[usize] {
        &self.taken
    }

    pub fn facts(&self) -> Value {
        let renumber = |value: &Value, offset: usize| {
            json!(
                (value
                    .as_str()
                    .and_then(|id| id.parse::<usize>().ok())
                    .unwrap_or(0)
                    + offset)
                    .to_string()
            )
        };
        let mut targets = Vec::new();
        let mut truncated = false;
        for (plan, offset) in &self.plans {
            truncated |= plan.facts["contextTruncated"] == true;
            for target in plan.facts["targets"].as_array().into_iter().flatten() {
                let mut target = target.clone();
                target["id"] = renumber(&target["id"], *offset);
                for child in target["children"].as_array_mut().into_iter().flatten() {
                    if child.get("target").is_some() {
                        child["target"] = renumber(&child["target"], *offset);
                    }
                }
                targets.push(target);
            }
        }
        let mut facts = json!({ "targets": targets });
        if truncated {
            facts["contextTruncated"] = json!(true);
        }
        facts
    }

    pub fn schema(&self) -> Value {
        schema(self.total)
    }

    /// Each plan's identities from the call's answer; a plan whose part is incomplete gets none.
    pub fn split(&self, value: &Value) -> Vec<Option<Vec<GeneratedIdentity>>> {
        let values = value["identities"].as_array().cloned().unwrap_or_default();
        self.plans
            .iter()
            .map(|(plan, offset)| {
                let mut part = Vec::new();
                for value in &values {
                    let index: usize = value["id"].as_str()?.parse().ok()?;
                    if (*offset..offset + plan.targets.len()).contains(&index) {
                        let mut value = value.clone();
                        value["id"] = json!((index - offset).to_string());
                        part.push(value);
                    }
                }
                plan.decode(json!({ "identities": part }))
            })
            .collect()
    }
}

fn schema(targets: usize) -> Value {
    json!({"type":"object","properties":{"identities":{"type":"array","items":{
        "type":"object","properties":{"id":{"type":"string","enum":(0..targets).map(|i| i.to_string()).collect::<Vec<_>>()},"title":{"type":"string"},"description":{"type":"string"}},
        "required":["id","title","description"],"additionalProperties":false}}},"required":["identities"],"additionalProperties":false})
}

impl Scheduler {
    pub fn prune(&mut self, work: &[MetadataWork]) {
        let mut ids = BTreeSet::new();
        for source in work {
            ids.insert(source.workspace.id.as_uuid());
            for tab in &source.tabs {
                ids.insert(tab.id.as_uuid());
                ids.extend(tab.panes.keys().map(|id| id.as_uuid()));
            }
        }
        self.cache.retain(|id, _| ids.contains(id));
        self.pending.retain(|id, _| ids.contains(id));
        self.retry.retain(|id, _| ids.contains(id));
    }

    pub fn fail(&mut self, workspace: Uuid, now: u64) {
        let attempts = self
            .retry
            .get(&workspace)
            .map_or(1, |(_, attempts)| attempts + 1)
            .min(6);
        self.retry.insert(
            workspace,
            (now + (10 * 2_u64.pow(attempts - 1)).min(300), attempts),
        );
    }

    pub fn applied(&mut self, plan: &Plan, identities: &[GeneratedIdentity], now: u64) {
        for identity in identities {
            if let Some(key) = plan.keys.get(&identity.id) {
                self.cache.insert(
                    identity.id,
                    Cached {
                        key: key.clone(),
                        generated_at: now,
                        identity: identity.clone(),
                    },
                );
                self.pending.remove(&identity.id);
            }
        }
        self.retry.remove(&plan.workspace);
    }

    pub fn plan(
        &mut self,
        source: &MetadataWork,
        observations: &BTreeMap<Uuid, Observation>,
        now: u64,
    ) -> Option<Plan> {
        let workspace = source.workspace.id.as_uuid();
        let current = |id| {
            self.cache.get(&id).map(|c| c.identity.clone()).or_else(|| {
                source.identities.iter().find(|i| i.id == id).and_then(|i| {
                    Some(GeneratedIdentity {
                        id,
                        title: i.title.clone()?,
                        description: i.description.clone().unwrap_or_default(),
                    })
                })
            })
        };
        let mut nodes = BTreeMap::new();
        // A Tab with one Pane is that Pane: it gets no title of its own (it carries the Pane's,
        // below), and its Workspace sees the Pane in its place.
        let single = |tab: &stoa_domain::Tab| tab.panes.len() == 1;
        for tab in &source.tabs {
            for pane in tab.panes.values() {
                let id = pane.id.as_uuid();
                let observation = observations.get(&id).cloned();
                let key = observation
                    .as_ref()
                    .map(|o| fingerprint(&o.facts))
                    .or_else(|| self.cache.get(&id).map(|c| c.key.clone()))
                    .unwrap_or_else(|| fingerprint(&pane.content));
                nodes.insert(
                    id,
                    Node {
                        id,
                        parent: Some(if single(tab) {
                            workspace
                        } else {
                            tab.id.as_uuid()
                        }),
                        kind: "pane",
                        key,
                        observation,
                        children: vec![],
                        current: current(id),
                    },
                );
            }
            if single(tab) {
                continue;
            }
            let id = tab.id.as_uuid();
            let children: Vec<_> = tab.panes.keys().map(|id| id.as_uuid()).collect();
            nodes.insert(
                id,
                aggregate(id, Some(workspace), "tab", children, &nodes, current(id)),
            );
        }
        let children = source
            .tabs
            .iter()
            .map(|tab| match tab.panes.keys().next() {
                Some(pane) if single(tab) => pane.as_uuid(),
                _ => tab.id.as_uuid(),
            })
            .collect();
        // The name a Pane shows when a person named it, in Stoa or in its agent's own record; a
        // title the agent or Stoa made up is not one.
        let shown_name = |id: &Uuid| {
            source
                .identities
                .iter()
                .find(|identity| identity.id == *id)
                .and_then(|identity| {
                    identity.manual_title.as_deref().or(identity
                        .native_title
                        .as_deref()
                        .filter(|_| identity.native_title_named))
                })
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(|name| clip(name, 80))
        };
        // A one-Pane Tab carries what its Pane shows, copied without the model, so every place
        // that names the Tab names the Pane. A model call copies what it gives a Pane
        // ([`Plan::follows`]); this catches what changed otherwise, as a Pane's rename, once.
        let shown = |pane: Uuid| match (shown_name(&pane), current(pane)) {
            (Some(name), generated) => {
                Some((name, generated.map(|g| g.description).unwrap_or_default()))
            }
            (None, Some(generated)) => Some((generated.title, generated.description)),
            (None, None) => None,
        };
        let renamed = |id: Uuid| {
            source
                .identities
                .iter()
                .any(|identity| identity.id == id && identity.manual_title.is_some())
        };
        let copies: Vec<_> = source
            .tabs
            .iter()
            .filter(|tab| single(tab) && !renamed(tab.id.as_uuid()))
            .filter_map(|tab| {
                let (title, description) = shown(tab.panes.keys().next()?.as_uuid())?;
                let id = tab.id.as_uuid();
                let held = current(id).map(|identity| (identity.title, identity.description));
                (held.as_ref() != Some(&(title.clone(), description.clone()))).then_some(
                    GeneratedIdentity {
                        id,
                        title,
                        description,
                    },
                )
            })
            .collect();
        if !copies.is_empty()
            && self
                .retry
                .get(&workspace)
                .is_none_or(|(until, _)| now >= *until)
        {
            return Some(Plan {
                workspace,
                keys: copies
                    .iter()
                    .map(|copy| (copy.id, "follows its pane".to_owned()))
                    .collect(),
                targets: Vec::new(),
                facts: Value::Null,
                defaults: copies,
                follows: BTreeMap::new(),
            });
        }
        nodes.insert(
            workspace,
            aggregate(
                workspace,
                None,
                "workspace",
                children,
                &nodes,
                current(workspace),
            ),
        );
        let mut due = Vec::new();
        for node in nodes.values() {
            if node.observation.is_none() {
                continue;
            }
            // An item without activity keeps no generated title, so it shows its own default.
            let default_copy =
                node.idle() && node.current.as_ref().is_some_and(|i| !i.is_cleared());
            if self
                .cache
                .get(&node.id)
                .is_some_and(|cached| cached.key == node.key)
                && !node.needs_title()
                && !default_copy
            {
                self.pending.remove(&node.id);
                continue;
            }
            let pending = self
                .pending
                .entry(node.id)
                .or_insert((node.key.clone(), now));
            if pending.0 != node.key {
                *pending = (node.key.clone(), now);
            }
            let unnamed = node
                .current
                .as_ref()
                .is_none_or(|i| i.description.is_empty() || placeholder_title(&i.title));
            // A new item is named at once and a finished turn renames its Pane at once: that is
            // when people look at the titles again. A Pane's change that did not end a turn waits,
            // so a short turn costs one call at its end; a moved or removed item does not.
            let running = node.kind == "pane"
                && node
                    .observation
                    .as_ref()
                    .is_some_and(|o| o.meaningful && !o.completed);
            let wait = if running && !unnamed {
                RUNNING_REFRESH
            } else {
                SETTLE
            };
            if now.saturating_sub(pending.1) >= wait {
                due.push((!unnamed, node.kind != "pane", pending.1, node.id));
            }
        }
        // Content updates travel with their dirty Pane. Don't spend a parent-only
        // call summarizing the old child summary during the Pane's cooldown.
        let mut pending_ancestors = BTreeSet::new();
        for node in nodes.values().filter(|node| {
            node.kind == "pane"
                && node.observation.is_some()
                && (self.cache.get(&node.id).is_none_or(|c| c.key != node.key)
                    || node.needs_title())
        }) {
            let mut parent = node.parent;
            while let Some(id) = parent {
                pending_ancestors.insert(id);
                parent = nodes[&id].parent;
            }
        }
        due.retain(|entry| !pending_ancestors.contains(&entry.3));
        due.sort();
        let mut selected = BTreeSet::new();
        for (_, _, _, id) in &due {
            if nodes[id].kind == "pane" {
                selected.insert(*id);
                if selected.len() == MAX_PANES {
                    break;
                }
            }
        }
        if selected.is_empty() {
            selected.extend(due.iter().take(2).map(|d| d.3));
        }
        for id in selected.clone() {
            let mut parent = nodes[&id].parent;
            while let Some(id) = parent {
                let node = &nodes[&id];
                // These outputs share the already-budgeted model call. A recent
                // parent result must not delay this child's ancestors by 45s.
                if node.observation.is_some() {
                    selected.insert(id);
                }
                parent = node.parent;
            }
        }
        if selected.is_empty() {
            return None;
        }
        let keys: BTreeMap<Uuid, String> = selected
            .iter()
            .map(|id| (*id, nodes[id].key.clone()))
            .collect();
        let defaults = selected
            .iter()
            .filter(|id| {
                nodes[id]
                    .observation
                    .as_ref()
                    .is_some_and(|o| !o.meaningful)
            })
            .map(|id| GeneratedIdentity::cleared(*id))
            .collect::<Vec<_>>();
        let targets: Vec<_> = selected
            .into_iter()
            .filter(|id| !defaults.iter().any(|i| i.id == *id))
            .collect();
        if (!targets.is_empty() && now.saturating_sub(self.last_request) < REQUEST_GAP)
            || self
                .retry
                .get(&workspace)
                .is_some_and(|(until, _)| now < *until)
        {
            return None;
        }
        let mut facts = json!({"targets":targets.iter().enumerate().map(|(index,id)| {
            let node = &nodes[id];
            let mut children = node.children.clone();
            children.sort_by_key(|id| !targets.contains(id));
            let mut target = json!({"id":index.to_string(),"kind":node.kind,"current":node.current.as_ref().map(summary),
                "facts":if node.kind=="pane" {node.observation.as_ref().map(|o|o.facts.clone())} else {None},
                "children":children.iter().take(4).map(|child| {
                    if let Some(index) = targets.iter().position(|id|id==child) {json!({"target":index.to_string()})}
                    else {json!({"summary":nodes[child].current.as_ref().map(summary),"meaningful":nodes[child].observation.as_ref().map(|o|o.meaningful)})}
                }).collect::<Vec<_>>(),"additionalChildren":node.children.len().saturating_sub(4)});
            if node.kind == "pane" && let Some(name) = shown_name(id) {
                target["name"] = json!(name);
            }
            target
        }).collect::<Vec<_>>()});
        for limit in [120, 60, 30] {
            if facts.to_string().len() <= INPUT_LIMIT {
                break;
            }
            compact_strings(&mut facts, limit);
            facts["contextTruncated"] = json!(true);
        }
        if facts.to_string().len() > INPUT_LIMIT {
            return None;
        }
        let follows: BTreeMap<_, _> = source
            .tabs
            .iter()
            .filter(|tab| single(tab) && !renamed(tab.id.as_uuid()))
            .filter_map(|tab| {
                let pane = tab.panes.keys().next()?.as_uuid();
                keys.contains_key(&pane)
                    .then(|| (pane, (tab.id.as_uuid(), shown_name(&pane))))
            })
            .collect();
        let mut keys = keys;
        for (tab, _) in follows.values() {
            keys.insert(*tab, "follows its pane".to_owned());
        }
        let mut plan = Plan {
            workspace,
            keys,
            targets,
            facts,
            defaults,
            follows,
        };
        let copies = plan.copies(&plan.defaults);
        plan.defaults.extend(copies);
        Some(plan)
    }
}

fn compact_strings(value: &mut Value, limit: usize) {
    match value {
        Value::String(text) => *text = clip(text, limit),
        Value::Array(items) => {
            for item in items {
                compact_strings(item, limit);
            }
        }
        Value::Object(object) => {
            for item in object.values_mut() {
                compact_strings(item, limit);
            }
        }
        _ => {}
    }
}

fn summary(identity: &GeneratedIdentity) -> Value {
    // Keep useful context from an earlier generation without anchoring the model
    // to the initial label that generation mistakenly preserved.
    json!({"title":(!placeholder_title(&identity.title)).then(|| clip(&identity.title,50)),"description":clip(&identity.description,100)})
}
fn aggregate(
    id: Uuid,
    parent: Option<Uuid>,
    kind: &'static str,
    mut children: Vec<Uuid>,
    nodes: &BTreeMap<Uuid, Node>,
    current: Option<GeneratedIdentity>,
) -> Node {
    children.sort();
    let key = fingerprint(
        &children
            .iter()
            .map(|id| (id, &nodes[id].key))
            .collect::<Vec<_>>(),
    );
    let meaningful = children.iter().any(|id| {
        nodes[id].observation.as_ref().map_or_else(
            || {
                nodes[id]
                    .current
                    .as_ref()
                    .is_some_and(|i| !i.description.is_empty())
            },
            |o| o.meaningful,
        )
    });
    let known = children.iter().all(|id| nodes[id].observation.is_some());
    let completed = children
        .iter()
        .any(|id| nodes[id].observation.as_ref().is_some_and(|o| o.completed));
    Node {
        id,
        parent,
        kind,
        key,
        children,
        current,
        observation: (meaningful || known).then_some(Observation {
            facts: Value::Null,
            meaningful,
            completed,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::{DaemonId, Name, PaneId, Tab, TabId, Workspace, WorkspaceId};

    fn fixture(count: usize) -> (MetadataWork, BTreeMap<Uuid, Observation>) {
        let workspace_id = WorkspaceId::from_uuid(Uuid::from_u128(1));
        let mut tabs = Vec::new();
        let mut observed = BTreeMap::new();
        for i in 0..count {
            let pane = PaneId::from_uuid(Uuid::from_u128(1000 + i as u128));
            tabs.push(Tab::new_root_agent(
                TabId::from_uuid(Uuid::from_u128(100 + i as u128)),
                workspace_id,
                pane,
                Name::new("Terminal").unwrap(),
                "codex",
                format!("thread-{i}"),
            ));
            observed.insert(
                pane.as_uuid(),
                Observation {
                    facts: agent_facts(&[&format!("task {i}")], None),
                    meaningful: true,
                    completed: false,
                },
            );
        }
        let mut workspace = Workspace::new(
            workspace_id,
            DaemonId::new(),
            Name::new("Workspace 1").unwrap(),
            tabs[0].id,
        );
        workspace.tab_ids = tabs.iter().map(|t| t.id).collect();
        (
            MetadataWork {
                workspace,
                tabs,
                identities: Vec::new(),
            },
            observed,
        )
    }
    /// Gives the first Tab a second Pane.
    fn split(source: &mut MetadataWork, observed: &mut BTreeMap<Uuid, Observation>) {
        let tab = &mut source.tabs[0];
        let first = tab.panes.values().next().unwrap().clone();
        let id = PaneId::from_uuid(Uuid::from_u128(1100));
        tab.panes.insert(
            id,
            stoa_domain::Pane {
                id,
                ..first.clone()
            },
        );
        observed.insert(id.as_uuid(), observed[&first.id.as_uuid()].clone());
    }
    fn output(plan: &Plan) -> Vec<GeneratedIdentity> {
        plan.decode(json!({"identities":plan.targets.iter().enumerate().map(|(i,_)|json!({"id":i.to_string(),"title":"Known task","description":"Known summary"})).collect::<Vec<_>>()})).unwrap()
    }
    fn seed(
        scheduler: &mut Scheduler,
        source: &MetadataWork,
        observed: &BTreeMap<Uuid, Observation>,
    ) {
        assert!(scheduler.plan(source, observed, 1000).is_none());
        for now in (1002..2000).step_by(10) {
            let Some(plan) = scheduler.plan(source, observed, now) else {
                break;
            };
            scheduler.applied(&plan, &output(&plan), now);
        }
    }

    #[test]
    fn first_requests_name_two_panes_and_ancestors_without_waiting_for_other_agents() {
        let (source, mut observed) = fixture(3);
        observed.remove(&Uuid::from_u128(1002)); // recovering/empty sibling
        let mut scheduler = Scheduler::default();
        assert!(scheduler.plan(&source, &observed, 1000).is_none());
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        // Two Panes and the Workspace; a one-Pane Tab is its Pane.
        assert_eq!(plan.targets.len(), 3);
        assert!(plan.targets.contains(&source.workspace.id.as_uuid()));
        assert!(!plan.targets.contains(&Uuid::from_u128(1002)));
        assert!(!plan.facts.to_string().contains("00000000-"));
    }

    #[test]
    fn unchanged_activity_and_restarted_cache_make_no_calls() {
        let (source, observed) = fixture(2);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        for now in [1100, 2000, 9000] {
            assert!(scheduler.plan(&source, &observed, now).is_none());
        }
        let bytes = serde_json::to_vec(&scheduler.cache).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("task 0"));
        let mut restarted = Scheduler {
            cache: serde_json::from_slice(&bytes).unwrap(),
            ..Default::default()
        };
        assert!(restarted.plan(&source, &observed, 10000).is_none());
    }

    #[test]
    fn restarted_cache_repairs_placeholder_titles_without_renaming_known_siblings() {
        let (mut source, mut observed) = fixture(2);
        split(&mut source, &mut observed);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        let workspace = source.workspace.id.as_uuid();
        let tab = source.tabs[0].id.as_uuid();
        let pane = Uuid::from_u128(1000);
        // An earlier model call preserved initial labels but generated useful descriptions.
        for (id, title) in [
            (workspace, "Workspace 13"),
            (tab, "Terminal"),
            (pane, "Terminal"),
        ] {
            scheduler.cache.get_mut(&id).unwrap().identity.title = title.into();
        }
        source.identities = scheduler
            .cache
            .values()
            .map(|cached| stoa_protocol::IdentityView {
                id: cached.identity.id,
                title: Some(cached.identity.title.clone()),
                description: Some(cached.identity.description.clone()),
                manual_title: Some("My manual title".into()),
                native_title: None,
                native_title_named: false,
                revision: 0,
            })
            .collect();
        let mut restarted = Scheduler {
            cache: serde_json::from_slice(&serde_json::to_vec(&scheduler.cache).unwrap()).unwrap(),
            ..Default::default()
        };
        assert!(restarted.plan(&source, &observed, 1100).is_none());
        let plan = restarted.plan(&source, &observed, 1102).unwrap();
        assert_eq!(plan.targets, vec![workspace, tab, pane]);
        let targets = plan.facts["targets"].as_array().unwrap();
        assert!(targets.iter().all(|t| t["current"]["title"].is_null()));
        assert!(
            targets
                .iter()
                .all(|t| t["current"]["description"] == "Known summary")
        );
        assert_eq!(targets[0]["children"][1]["summary"]["title"], "Known task");
        // The name a Pane shows is context for its title; a Workspace's or Tab's is not given.
        assert_eq!(targets[2]["name"], "My manual title");
        assert!(targets[..2].iter().all(|t| t.get("name").is_none()));
        restarted.applied(&plan, &output(&plan), 1102);
        assert!(restarted.plan(&source, &observed, 1104).is_none());
    }

    #[test]
    fn a_placeholder_parent_is_repaired_even_with_unchanged_named_children() {
        let (source, observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        let workspace = source.workspace.id.as_uuid();
        scheduler.cache.get_mut(&workspace).unwrap().identity.title = "Workspace 14".into();
        assert!(scheduler.plan(&source, &observed, 1100).is_none());
        let plan = scheduler.plan(&source, &observed, 1102).unwrap();
        assert_eq!(plan.targets, vec![workspace]);
        assert_eq!(
            plan.facts["targets"][0]["children"][0]["summary"]["title"],
            "Known task"
        );
    }

    #[test]
    fn placeholder_model_results_back_off_instead_of_becoming_successful_cache() {
        let (source, observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        scheduler.plan(&source, &observed, 1000);
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        for placeholder in [
            "Workspace",
            "Workspace 14",
            "Terminal",
            "Agent",
            "Codex",
            "Subagent",
        ] {
            let mut identities = json!({"identities":plan.targets.iter().enumerate().map(|(i,_)|json!({"id":i.to_string(),"title":"번역 앱 검토","description":"구현 상태를 확인한다."})).collect::<Vec<_>>()});
            identities["identities"][0]["title"] = json!(placeholder);
            assert!(plan.decode(identities).is_none(), "{placeholder}");
        }
        scheduler.fail(plan.workspace, 1002);
        assert!(scheduler.cache.is_empty());
        assert!(scheduler.plan(&source, &observed, 1011).is_none());
        assert!(scheduler.plan(&source, &observed, 1012).is_some());
    }

    #[test]
    fn a_turn_end_renames_at_once_and_a_running_turn_only_after_two_minutes() {
        let (source, mut observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        let pane = Uuid::from_u128(1000);
        let mut observe = |requests: &[&str], answer: Option<&str>| {
            observed.insert(
                pane,
                Observation {
                    facts: agent_facts(requests, answer),
                    meaningful: true,
                    completed: answer.is_some(),
                },
            );
            observed.clone()
        };
        // The turn ended: renamed as soon as the change settles.
        let ended = observe(&["task 0"], Some("done"));
        assert!(scheduler.plan(&source, &ended, 1005).is_none());
        let plan = scheduler.plan(&source, &ended, 1007).unwrap();
        scheduler.applied(&plan, &output(&plan), 1007);
        // A new request alone waits two minutes for a turn that keeps running.
        let running = observe(&["task 0", "new task"], None);
        assert!(scheduler.plan(&source, &running, 1020).is_none());
        assert!(scheduler.plan(&source, &running, 1139).is_none());
        let plan = scheduler.plan(&source, &running, 1140).unwrap();
        scheduler.applied(&plan, &output(&plan), 1140);
        // A short turn costs one call, at its end.
        let short = observe(&["task 0", "new task", "short task"], None);
        assert!(scheduler.plan(&source, &short, 1200).is_none());
        assert!(scheduler.plan(&source, &short, 1229).is_none());
        let ended = observe(&["task 0", "new task", "short task"], Some("done"));
        assert!(scheduler.plan(&source, &ended, 1230).is_none());
        assert!(scheduler.plan(&source, &ended, 1232).is_some());
    }

    #[test]
    fn parents_wait_for_dirty_child_instead_of_resummarizing_old_summaries() {
        let (source, mut observed) = fixture(2);
        observed.get_mut(&Uuid::from_u128(1001)).unwrap().completed = true;
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        observed.get_mut(&Uuid::from_u128(1000)).unwrap().facts =
            agent_facts(&["task 0", "changed task"], None);
        assert!(scheduler.plan(&source, &observed, 1010).is_none());
        assert!(scheduler.plan(&source, &observed, 1129).is_none());
        assert!(scheduler.plan(&source, &observed, 1130).is_some());
    }

    #[test]
    fn reorder_is_free_and_removal_only_updates_the_parent() {
        let (mut source, observed) = fixture(2);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        source.tabs.reverse();
        source.workspace.tab_ids.reverse();
        assert!(scheduler.plan(&source, &observed, 2000).is_none());
        source.tabs.pop();
        source.workspace.tab_ids.pop();
        assert!(scheduler.plan(&source, &observed, 2000).is_none());
        let plan = scheduler.plan(&source, &observed, 2002).unwrap();
        assert_eq!(plan.targets, vec![source.workspace.id.as_uuid()]);
    }

    #[test]
    fn a_large_initial_backlog_obeys_the_host_request_budget() {
        let (source, observed) = fixture(MAX_PANES + 2);
        let mut scheduler = Scheduler::default();
        scheduler.plan(&source, &observed, 1000);
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        assert_eq!(plan.panes(), MAX_PANES);
        scheduler.last_request = 1002;
        scheduler.applied(&plan, &output(&plan), 1009);
        assert!(scheduler.plan(&source, &observed, 1004).is_none());
        let next = scheduler.plan(&source, &observed, 1012).unwrap();
        assert!(next.targets.contains(&source.workspace.id.as_uuid()));
        assert!(
            next.targets
                .contains(&Uuid::from_u128(1000 + MAX_PANES as u128))
        );
        assert!(!next.targets.contains(&Uuid::from_u128(1000)));
    }

    #[test]
    fn unicode_heavy_context_is_compacted_instead_of_starving_the_workspace() {
        let (mut source, mut observed) = fixture(8);
        let mut ids = vec![source.workspace.id.as_uuid()];
        for tab in &source.tabs {
            ids.push(tab.id.as_uuid());
            ids.extend(tab.panes.keys().map(|id| id.as_uuid()));
        }
        source.identities = ids
            .into_iter()
            .map(|id| stoa_protocol::IdentityView {
                id,
                title: Some("😀".repeat(80)),
                description: Some("😀".repeat(240)),
                manual_title: None,
                native_title: None,
                native_title_named: false,
                revision: 0,
            })
            .collect();
        for observation in observed.values_mut() {
            observation.facts = agent_facts(
                &[&"😀".repeat(1000), &"🦊".repeat(1000)],
                Some(&"🌲".repeat(1000)),
            );
            observation.facts["extra"] = json!("😀".repeat(5000));
            observation.completed = true;
        }
        let mut scheduler = Scheduler::default();
        scheduler.plan(&source, &observed, 1000);
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        assert!(plan.facts.to_string().len() <= INPUT_LIMIT);
        assert_eq!(plan.facts["contextTruncated"], true);
    }

    #[test]
    fn agent_facts_keep_the_latest_requests_and_both_ends_of_a_long_answer() {
        let facts = agent_facts(&["first", "a", "b", "c", "d", "e"], None);
        assert_eq!(facts["firstRequest"], "first");
        assert_eq!(facts["recentRequests"], json!(["b", "c", "d", "e"]));
        assert!(facts["latestAnswer"].is_null());
        let only = agent_facts(&["first"], Some("short answer"));
        assert_eq!(only["recentRequests"], json!([]));
        assert_eq!(only["latestAnswer"], "short answer");
        let answer = format!("{}{}", "가".repeat(600), "나".repeat(400));
        let long = agent_facts(&["first"], Some(&answer));
        let expected = format!("{} … {}", "가".repeat(400), "나".repeat(300));
        assert_eq!(long["latestAnswer"], expected);
    }

    #[test]
    fn incremental_input_reuses_summaries_instead_of_sibling_transcripts() {
        let (source, mut observed) = fixture(50);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        let secret_marker = "UNCHANGED_SIBLING_TRANSCRIPT";
        // Seed large stable facts without making them dirty.
        for (id, observation) in &mut observed {
            observation.facts = agent_facts(
                &[&secret_marker.repeat(30)],
                Some(&secret_marker.repeat(30)),
            );
            scheduler.cache.get_mut(id).unwrap().key = fingerprint(&observation.facts);
        }
        observed.get_mut(&Uuid::from_u128(1049)).unwrap().facts = agent_facts(&["new goal"], None);
        observed.get_mut(&Uuid::from_u128(1049)).unwrap().completed = true;
        assert!(scheduler.plan(&source, &observed, 3000).is_none());
        let plan = scheduler.plan(&source, &observed, 3002).unwrap();
        assert_eq!(
            plan.targets
                .iter()
                .filter(|id| id.as_u128() >= 1000)
                .count(),
            1
        );
        assert!(!plan.facts.to_string().contains(secret_marker));
        assert!(plan.facts.to_string().len() < INPUT_LIMIT);
        assert!(
            plan.facts.to_string().len()
                < serde_json::to_vec(&observed.values().map(|o| &o.facts).collect::<Vec<_>>())
                    .unwrap()
                    .len()
                    / 10
        );
    }

    #[test]
    fn workspaces_that_changed_together_share_one_call() {
        let workspace = |n: u128, panes: usize| {
            let workspace_id = WorkspaceId::from_uuid(Uuid::from_u128(n));
            let mut observed = BTreeMap::new();
            let tabs: Vec<_> = (0..panes as u128)
                .map(|i| {
                    let pane = PaneId::from_uuid(Uuid::from_u128(n * 10_000 + 1000 + i));
                    observed.insert(
                        pane.as_uuid(),
                        Observation {
                            facts: agent_facts(&[&format!("task {n}-{i}")], None),
                            meaningful: true,
                            completed: false,
                        },
                    );
                    Tab::new_root_agent(
                        TabId::from_uuid(Uuid::from_u128(n * 10_000 + 100 + i)),
                        workspace_id,
                        pane,
                        Name::new("Terminal").unwrap(),
                        "codex",
                        format!("thread-{n}-{i}"),
                    )
                })
                .collect();
            let mut workspace = Workspace::new(
                workspace_id,
                DaemonId::new(),
                Name::new("Workspace 1").unwrap(),
                tabs[0].id,
            );
            workspace.tab_ids = tabs.iter().map(|t| t.id).collect();
            (
                MetadataWork {
                    workspace,
                    tabs,
                    identities: Vec::new(),
                },
                observed,
            )
        };
        let (first, first_observed) = workspace(1, 2);
        let (second, second_observed) = workspace(2, 3);
        let (third, third_observed) = workspace(3, 2);
        let mut scheduler = Scheduler::default();
        let plans: Vec<_> = [
            (&first, &first_observed),
            (&second, &second_observed),
            (&third, &third_observed),
        ]
        .iter()
        .map(|(source, observed)| {
            scheduler.plan(source, observed, 1000);
            scheduler.plan(source, observed, 1002).unwrap()
        })
        .collect();
        // Two and three Panes fit one call; two more would pass the Pane limit.
        let batch = Batch::new(&plans);
        assert_eq!(batch.taken(), [0, 1]);
        let facts = batch.facts();
        let targets = facts["targets"].as_array().unwrap();
        assert_eq!(
            targets.len(),
            plans[0].targets.len() + plans[1].targets.len()
        );
        let offset = plans[0].targets.len();
        // A child reference in the second plan points past the first plan's targets.
        let second_refs: Vec<usize> = targets[offset..]
            .iter()
            .flat_map(|t| t["children"].as_array().unwrap().iter())
            .filter_map(|c| c["target"].as_str()?.parse().ok())
            .collect();
        assert!(!second_refs.is_empty());
        assert!(second_refs.iter().all(|index| *index >= offset));
        let answer = json!({"identities": targets.iter().map(|t| json!({
            "id": t["id"], "title": format!("Title {}", t["id"].as_str().unwrap()), "description": "Known summary"
        })).collect::<Vec<_>>()});
        let parts = batch.split(&answer);
        // Each plan gets its targets and the copies its one-Pane Tabs take.
        let first_part = parts[0].as_ref().unwrap();
        assert_eq!(first_part.len(), plans[0].keys.len());
        assert!(first_part.iter().all(|i| plans[0].keys.contains_key(&i.id)));
        let second_part = parts[1].as_ref().unwrap();
        assert!(
            second_part
                .iter()
                .all(|i| plans[1].keys.contains_key(&i.id))
        );
        assert_eq!(second_part[0].title, format!("Title {offset}"));
        // A plan the answer left out gets nothing; the other keeps its identities.
        let partial = json!({"identities": answer["identities"].as_array().unwrap()[..offset]});
        let parts = batch.split(&partial);
        assert!(parts[0].is_some());
        assert!(parts[1].is_none());
    }

    #[test]
    fn workspaces_renamed_without_panes_still_fill_a_call_only_so_far() {
        let (source, _) = fixture(1);
        let plans: Vec<_> = (0..40)
            .map(|n| {
                let mut source = source.clone();
                source.workspace.id = WorkspaceId::from_uuid(Uuid::from_u128(50_000 + n));
                Plan {
                    workspace: source.workspace.id.as_uuid(),
                    keys: BTreeMap::new(),
                    targets: vec![source.workspace.id.as_uuid()],
                    facts: json!({"targets":[{"id":"0","kind":"workspace","children":[]}]}),
                    defaults: Vec::new(),
                    follows: BTreeMap::new(),
                }
            })
            .collect();
        assert_eq!(Batch::new(&plans).taken().len(), MAX_TARGETS);
    }

    #[test]
    fn failed_workspace_does_not_delay_another_workspace() {
        let (source, observed) = fixture(1);
        let mut other = source.clone();
        other.workspace.id = WorkspaceId::new();
        let mut scheduler = Scheduler::default();
        scheduler.plan(&source, &observed, 1000);
        scheduler.plan(&other, &observed, 1000);
        scheduler.fail(source.workspace.id.as_uuid(), 1001);
        assert!(scheduler.plan(&source, &observed, 1002).is_none());
        assert!(scheduler.plan(&other, &observed, 1002).is_some());
    }

    #[test]
    fn idle_terminal_cleanup_needs_no_model_and_limits_guard_output() {
        let (source, mut observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        observed.insert(
            Uuid::from_u128(1000),
            Observation {
                facts: json!({"runningExecutables":null}),
                meaningful: false,
                completed: false,
            },
        );
        scheduler.plan(&source, &observed, 2000);
        let plan = scheduler.plan(&source, &observed, 2002).unwrap();
        assert!(plan.targets.is_empty());
        assert_eq!(plan.defaults.len(), 3); // the Pane, its Workspace and its one-Pane Tab
        assert!(plan.defaults.iter().all(|i| i.description.is_empty()));
        scheduler.applied(&plan, &plan.defaults, 2002);
        assert!(scheduler.plan(&source, &observed, 2010).is_none());
        observed.get_mut(&Uuid::from_u128(1000)).unwrap().meaningful = true;
        assert!(scheduler.plan(&source, &observed, 2010).is_none());
        let plan = scheduler.plan(&source, &observed, 2012).unwrap();
        assert_eq!(plan.targets.len(), 2);
        let (source, observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        scheduler.plan(&source, &observed, 1000);
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        assert!(
            plan.decode(json!({"identities":[{"id":"999","title":"x","description":"x"}]}))
                .is_none()
        );
        // A model that leaves the title empty fails like one that returns a default name.
        assert!(
            plan.decode(json!({"identities":[{"id":"0","title":"","description":""},{"id":"1","title":"t","description":"d"}]}))
                .is_none()
        );
    }

    #[test]
    fn idle_items_clear_their_generated_titles_and_default_copies() {
        let (source, mut observed) = fixture(1);
        let mut scheduler = Scheduler::default();
        seed(&mut scheduler, &source, &observed);
        observed.insert(
            Uuid::from_u128(1000),
            Observation {
                facts: json!({"runningExecutables":null}),
                meaningful: false,
                completed: false,
            },
        );
        // Copies of the default names, as generated titles that kept an item's default, are
        // cleared as well.
        scheduler.plan(&source, &observed, 2000);
        let plan = scheduler.plan(&source, &observed, 2002).unwrap();
        let copies = plan
            .defaults
            .iter()
            .map(|identity| GeneratedIdentity {
                id: identity.id,
                title: "Terminal".into(),
                description: String::new(),
            })
            .collect::<Vec<_>>();
        scheduler.applied(&plan, &copies, 2002);
        scheduler.plan(&source, &observed, 2020);
        let plan = scheduler.plan(&source, &observed, 2022).unwrap();
        assert!(plan.targets.is_empty());
        assert_eq!(plan.defaults.len(), 3);
        assert!(plan.defaults.iter().all(GeneratedIdentity::is_cleared));
        scheduler.applied(&plan, &plan.defaults, 2022);
        assert!(scheduler.plan(&source, &observed, 2030).is_none());
        assert!(scheduler.plan(&source, &observed, 2040).is_none());
        // Activity names a cleared item again.
        observed.get_mut(&Uuid::from_u128(1000)).unwrap().meaningful = true;
        scheduler.plan(&source, &observed, 2050);
        let plan = scheduler.plan(&source, &observed, 2052).unwrap();
        assert_eq!(plan.targets.len(), 2);
    }

    #[test]
    fn a_one_pane_tab_is_its_pane_and_carries_its_title() {
        let (mut source, mut observed) = fixture(2);
        split(&mut source, &mut observed);
        let mut scheduler = Scheduler::default();
        let split_tab = source.tabs[0].id.as_uuid();
        let single_tab = source.tabs[1].id.as_uuid();
        let single_pane = Uuid::from_u128(1001);
        // The Tab with two Panes is named and the one-Pane Tab is not; the Workspace sees that
        // Tab's Pane in its place.
        assert!(scheduler.plan(&source, &observed, 1000).is_none());
        let plan = scheduler.plan(&source, &observed, 1002).unwrap();
        assert!(plan.targets.contains(&split_tab));
        assert!(!plan.targets.contains(&single_tab));
        assert!(plan.targets.contains(&single_pane));
        let workspace = plan.facts["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["kind"] == "workspace")
            .unwrap();
        let index = plan
            .targets
            .iter()
            .position(|id| *id == single_pane)
            .unwrap();
        assert!(
            workspace["children"]
                .as_array()
                .unwrap()
                .iter()
                .any(|child| child["target"].as_str() == Some(index.to_string().as_str()))
        );
        // The one-Pane Tab takes what its Pane gets, in the same result.
        let identities = output(&plan);
        let copy = identities.iter().find(|i| i.id == single_tab).unwrap();
        assert_eq!(
            (copy.title.as_str(), copy.description.as_str()),
            ("Known task", "Known summary")
        );
        scheduler.applied(&plan, &identities, 1002);
        assert!(scheduler.plan(&source, &observed, 1010).is_none());
        // A Tab still holding an older title of its own takes the Pane's, without the model.
        scheduler.cache.get_mut(&single_tab).unwrap().identity.title = "Old tab title".into();
        let copy = scheduler.plan(&source, &observed, 1012).unwrap();
        assert!(copy.targets.is_empty());
        assert_eq!(copy.defaults[0].title, "Known task");
        scheduler.applied(&copy, &copy.defaults, 1012);
        // A name a person gave the Pane is the one the Tab carries.
        source.identities = vec![stoa_protocol::IdentityView {
            id: single_pane,
            title: Some("Known task".into()),
            description: Some("Known summary".into()),
            manual_title: Some("My pane".into()),
            native_title: None,
            native_title_named: false,
            revision: 0,
        }];
        let copy = scheduler.plan(&source, &observed, 1020).unwrap();
        assert_eq!(copy.defaults[0].title, "My pane");
        assert_eq!(copy.defaults[0].description, "Known summary");
    }
}
