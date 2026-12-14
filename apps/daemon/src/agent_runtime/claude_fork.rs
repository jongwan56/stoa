//! Copies a Claude Code session into a new session of the same project, whole or up to a chosen
//! entry, writing the transcript in the format Claude Code's own fork writes, so that
//! `claude --resume <copy>` continues exactly where the copy ends. Also names a branch as Claude
//! Code's `/branch` command does, and tells which transcript entries are prompts the conversation
//! shows.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

/// Copies the session `session` kept in `transcript` into a new session next to it and returns the
/// new session's ID. `up_to` names the last entry to copy (`None` or empty copies everything); a
/// `title` that is not blank becomes the copy's own title.
pub(super) fn fork(
    transcript: &Path,
    session: &str,
    up_to: Option<&str>,
    title: Option<&str>,
) -> DaemonResult<String> {
    let folder = project_folder(transcript, session)?;
    let bytes = std::fs::read(transcript)?;
    let id = Uuid::new_v4().to_string();
    let records = copy(&bytes, session, up_to, title, &id)?;
    let mut text = String::new();
    for record in &records {
        text.push_str(&serde_json::to_string(record)?);
        text.push('\n');
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(folder.join(format!("{id}.jsonl")))?;
    file.write_all(text.as_bytes())?;
    Ok(id)
}

/// The folder a valid transcript of `session` is in.
fn project_folder(transcript: &Path, session: &str) -> DaemonResult<PathBuf> {
    let invalid = || {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.claude.invalidSession"
        ))
    };
    if Uuid::parse_str(session).is_err() || !transcript.is_absolute() {
        return Err(invalid());
    }
    if transcript.file_name() != Some(std::ffi::OsStr::new(&format!("{session}.jsonl"))) {
        return Err(invalid());
    }
    transcript
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(invalid)
}

fn compaction_unreadable() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.claude.compactionUnreadable"
    ))
}

fn no_messages(session: &str) -> DaemonError {
    DaemonError::remote(format!("Session {session} has no messages to fork"))
}

/// The lines of the copy, in the order they are written.
fn copy(
    bytes: &[u8],
    session: &str,
    up_to: Option<&str>,
    title: Option<&str>,
    fork_id: &str,
) -> DaemonResult<Vec<Value>> {
    let source = Source::read(bytes, session);
    let kept = source
        .entries
        .iter()
        .filter(|entry| !truthy(entry.get("isSidechain")))
        .cloned()
        .collect::<Vec<_>>();
    if kept.is_empty() {
        return Err(no_messages(session));
    }
    let copied = match up_to.filter(|id| !id.is_empty()) {
        None => kept,
        Some(target) => copy_up_to(kept, session, target)?,
    };
    let mut lines = Vec::new();
    if source.state.suppressed {
        lines.push(json!({
            "type": "history-suppression",
            "sessionId": fork_id,
            "cause": "fork_inherit",
            "ts": clock(),
        }));
    }
    let now = clock();
    lines.extend(rewrite(&copied, session, fork_id, &now)?);
    lines.extend(
        source
            .state
            .records(&source.entries, session, fork_id, &now),
    );
    if let Some(title) = title.map(str::trim).filter(|title| !title.is_empty()) {
        lines.push(json!({
            "type": "custom-title",
            "sessionId": fork_id,
            "customTitle": title,
            "uuid": Uuid::new_v4().to_string(),
            "timestamp": now,
        }));
    }
    Ok(lines)
}

/// The current UTC time as Claude Code writes it: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
fn clock() -> String {
    format!("{:.3}", jiff::Timestamp::now())
}

// ---------------------------------------------------------------------------------------------
// Reading the transcript

/// What the source transcript holds: its conversation entries in file order (sidechains and other
/// sessions' entries included) and the session records folded together.
struct Source {
    entries: Vec<Value>,
    state: SessionState,
}

impl Source {
    fn read(bytes: &[u8], session: &str) -> Self {
        let mut entries = Vec::new();
        let mut state = SessionState::default();
        for line in bytes.split(|byte| *byte == b'\n') {
            let start = line.iter().position(|byte| *byte > 0x20);
            let Some(start) = start else {
                continue;
            };
            let text = String::from_utf8_lossy(&line[start..]);
            let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let line = Value::Object(object);
            if is_entry(&line) {
                state.see_entry(&line, session);
                entries.push(line);
            } else {
                state.fold(&line, session);
            }
        }
        if state.uncovered
            && let Some(flow) = &mut state.flow
        {
            flow.incomplete = true;
        }
        Source { entries, state }
    }
}

fn is_entry(line: &Value) -> bool {
    matches!(
        kind(line),
        "user" | "assistant" | "attachment" | "system" | "progress"
    ) && line["uuid"].is_string()
}

/// JavaScript truthiness of an optional value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn kind(entry: &Value) -> &str {
    entry["type"].as_str().unwrap_or_default()
}

fn uuid_of(entry: &Value) -> &str {
    entry["uuid"].as_str().unwrap_or_default()
}

fn is_message(entry: &Value) -> bool {
    matches!(kind(entry), "user" | "assistant")
}

fn is_progress(entry: &Value) -> bool {
    kind(entry) == "progress"
}

fn is_boundary(entry: &Value) -> bool {
    kind(entry) == "system" && entry["subtype"] == "compact_boundary"
}

/// The preserved-messages descriptor of a compaction boundary, when it names an anchor.
fn descriptor(entry: &Value) -> Option<&Value> {
    let metadata = entry.get("compactMetadata")?;
    if !(metadata.is_object() || metadata.is_array()) {
        return None;
    }
    let present = |key| metadata.get(key).filter(|value: &&Value| !value.is_null());
    let descriptor = present("preservedMessages").or_else(|| present("preservedSegment"))?;
    descriptor.get("anchorUuid").map(|_| descriptor)
}

fn anchor(entry: &Value) -> Option<&Value> {
    descriptor(entry)?.get("anchorUuid")
}

fn anchored_on_itself(entry: &Value) -> bool {
    anchor(entry).and_then(Value::as_str) == Some(uuid_of(entry))
}

/// A boundary Claude Code writes when a person rewinds to before a compaction.
fn is_rewind(entry: &Value) -> bool {
    entry["compactMetadata"]["durationMs"].as_f64() == Some(0.0) && anchored_on_itself(entry)
}

fn is_real_compaction(entry: &Value) -> bool {
    is_boundary(entry) && !is_rewind(entry)
}

/// The entries a compaction boundary says it kept.
fn preserved_ids(entry: &Value) -> Vec<&str> {
    let metadata = &entry["compactMetadata"];
    let mut ids = metadata["preservedMessages"]["uuids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    let segment = &metadata["preservedSegment"];
    if segment.is_object() {
        ids.extend(
            ["headUuid", "tailUuid"]
                .map(|key| segment[key].as_str())
                .into_iter()
                .flatten(),
        );
    }
    ids
}

/// The prompt a queued-command attachment or a voice entry stands for.
fn queued_source(entry: &Value) -> Option<&str> {
    let source = match kind(entry) {
        "attachment" if entry["attachment"]["type"] == "queued_command" => {
            &entry["attachment"]["source_uuid"]
        }
        "system"
            if entry["subtype"] == "voice_call_talk" && entry["fold"]["command"].is_object() =>
        {
            &entry["fold"]["command"]["source_uuid"]
        }
        _ => return None,
    };
    source.as_str().filter(|source| !source.is_empty())
}

fn message_id(entry: &Value) -> Option<&str> {
    if kind(entry) != "assistant" {
        return None;
    }
    entry["message"]["id"].as_str().filter(|id| !id.is_empty())
}

fn blocks<'a>(entry: &'a Value, block_type: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
    entry["message"]["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |block| block["type"] == block_type)
}

fn result_ids(entry: &Value) -> impl Iterator<Item = &str> {
    blocks(entry, "tool_result").filter_map(|block| block["tool_use_id"].as_str())
}

// ---------------------------------------------------------------------------------------------
// The chain `claude --resume` follows

/// Entries keyed by uuid: a repeated uuid holds its last line's content in its first line's place.
struct Table {
    nodes: Vec<Node>,
    by_uuid: HashMap<String, usize>,
}

struct Node {
    uuid: String,
    entry: Value,
    /// Index of the uuid's first line in the list.
    first: usize,
    /// Index of the uuid's last line in the list.
    position: usize,
}

impl Table {
    fn of<'a>(entries: impl IntoIterator<Item = &'a Value>) -> Self {
        let mut table = Table {
            nodes: Vec::new(),
            by_uuid: HashMap::new(),
        };
        for (index, entry) in entries.into_iter().enumerate() {
            let uuid = uuid_of(entry);
            if let Some(&node) = table.by_uuid.get(uuid) {
                table.nodes[node].entry = entry.clone();
                table.nodes[node].position = index;
            } else {
                table.by_uuid.insert(uuid.to_owned(), table.nodes.len());
                table.nodes.push(Node {
                    uuid: uuid.to_owned(),
                    entry: entry.clone(),
                    first: index,
                    position: index,
                });
            }
        }
        table
    }

    fn find(&self, uuid: &str) -> Option<usize> {
        self.by_uuid.get(uuid).copied()
    }

    fn parent(&self, node: usize) -> Option<usize> {
        self.nodes[node].entry["parentUuid"]
            .as_str()
            .filter(|parent| !parent.is_empty())
            .and_then(|parent| self.find(parent))
    }

    fn set_parent(&mut self, node: usize, parent: Option<Value>) {
        let Some(entry) = self.nodes[node].entry.as_object_mut() else {
            return;
        };
        match parent {
            Some(parent) => {
                entry.insert("parentUuid".into(), parent);
            }
            None => {
                entry.remove("parentUuid");
            }
        }
    }

    /// Rewires the messages each compaction kept so that they hang below its summary.
    fn relink(&mut self) -> DaemonResult<()> {
        for boundary in 0..self.nodes.len() {
            if !is_boundary(&self.nodes[boundary].entry) {
                continue;
            }
            let metadata = self.nodes[boundary].entry["compactMetadata"].clone();
            let kept = &metadata["preservedMessages"];
            let segment = &metadata["preservedSegment"];
            if truthy(Some(kept)) {
                let Some(ids) = kept["uuids"].as_array() else {
                    return Err(compaction_unreadable());
                };
                let nodes = ids
                    .iter()
                    .map(|id| id.as_str().and_then(|id| self.find(id)))
                    .collect::<Option<Vec<_>>>();
                let Some(nodes) = nodes.filter(|nodes| !nodes.is_empty()) else {
                    continue;
                };
                let anchor = kept.get("anchorUuid").cloned();
                self.set_parent(nodes[0], anchor.clone());
                for pair in nodes.windows(2) {
                    let previous = self.nodes[pair[0]].uuid.clone();
                    self.set_parent(pair[1], Some(Value::String(previous)));
                }
                let last = Value::String(self.nodes[nodes[nodes.len() - 1]].uuid.clone());
                self.hang_below(anchor.as_ref(), Some(nodes[0]), Some(last));
            } else if truthy(Some(segment)) {
                let anchor = segment.get("anchorUuid").cloned();
                let head = segment["headUuid"].as_str().and_then(|id| self.find(id));
                if let Some(head) = head {
                    self.set_parent(head, anchor.clone());
                }
                self.hang_below(anchor.as_ref(), head, segment.get("tailUuid").cloned());
            }
        }
        Ok(())
    }

    /// Moves every entry but `except` whose parent is `anchor` below `tail`.
    fn hang_below(&mut self, anchor: Option<&Value>, except: Option<usize>, tail: Option<Value>) {
        for node in 0..self.nodes.len() {
            if Some(node) != except && self.nodes[node].entry.get("parentUuid") == anchor {
                self.set_parent(node, tail.clone());
            }
        }
    }
}

/// The chain `claude --resume` follows through a list of entries.
struct Resume {
    table: Table,
    /// Root first, with split assistant messages and parallel tool results completed.
    chain: Vec<usize>,
    /// The leaf the chain was found from, unless the fallback chose it.
    terminal: Option<usize>,
}

impl Resume {
    fn of<'a>(entries: impl IntoIterator<Item = &'a Value>) -> DaemonResult<Self> {
        let mut table = Table::of(entries);
        table.relink()?;
        let Some((tip, terminal)) = tip(&table) else {
            return Ok(Resume {
                table,
                chain: Vec::new(),
                terminal: None,
            });
        };
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = Some(tip);
        while let Some(node) = current {
            if !seen.insert(node) {
                break;
            }
            chain.push(node);
            current = table.parent(node);
        }
        chain.reverse();
        complete(&table, &mut chain);
        Ok(Resume {
            table,
            chain,
            terminal,
        })
    }

    fn uuids(&self) -> Vec<&str> {
        self.chain
            .iter()
            .map(|&node| self.table.nodes[node].uuid.as_str())
            .collect()
    }
}

fn leaf_candidate(entry: &Value) -> bool {
    !truthy(entry.get("isSidechain"))
        && !truthy(entry.get("teamName"))
        && !is_progress(entry)
        && !(kind(entry) == "attachment" && entry["attachment"]["type"] == "fork_briefing")
}

/// The message a resume ends at, and the leaf it was reached from.
fn tip(table: &Table) -> Option<(usize, Option<usize>)> {
    let nodes = &table.nodes;
    let mut has_child = vec![false; nodes.len()];
    for (node, item) in nodes.iter().enumerate() {
        if leaf_candidate(&item.entry)
            && let Some(parent) = table.parent(node)
        {
            has_child[parent] = true;
        }
    }
    let mut leaves = (0..nodes.len())
        .filter(|&node| leaf_candidate(&nodes[node].entry) && !has_child[node])
        .collect::<Vec<_>>();
    leaves.sort_by_key(|&node| std::cmp::Reverse(nodes[node].position));
    let mut failed = HashSet::new();
    for leaf in leaves {
        let mut passed = HashSet::new();
        let mut current = Some(leaf);
        while let Some(node) = current {
            if passed.contains(&node) || failed.contains(&node) {
                break;
            }
            if is_message(&nodes[node].entry) {
                return Some((node, Some(leaf)));
            }
            passed.insert(node);
            current = table.parent(node);
        }
        failed.extend(passed);
    }
    // No leaf leads to a message: take the latest message above any entry without children.
    let mut parented = vec![false; nodes.len()];
    for node in 0..nodes.len() {
        if let Some(parent) = table.parent(node) {
            parented[parent] = true;
        }
    }
    let mut found = Vec::new();
    for start in (0..nodes.len()).filter(|&node| !parented[node]) {
        let mut seen = HashSet::new();
        let mut current = Some(start);
        while let Some(node) = current {
            if !seen.insert(node) {
                break;
            }
            if is_message(&nodes[node].entry) {
                found.push(node);
                break;
            }
            current = table.parent(node);
        }
    }
    let plain = found
        .iter()
        .copied()
        .filter(|&node| {
            let entry = &nodes[node].entry;
            !truthy(entry.get("isSidechain"))
                && !truthy(entry.get("teamName"))
                && !truthy(entry.get("isMeta"))
        })
        .collect::<Vec<_>>();
    let pool = if plain.is_empty() { found } else { plain };
    let mut best: Option<usize> = None;
    for node in pool {
        if best.is_none_or(|best| nodes[node].position > nodes[best].position) {
            best = Some(node);
        }
    }
    best.map(|node| (node, None))
}

enum Owner<'a> {
    One(&'a str, usize),
    Contested,
}

/// Whether two entries were written by the same conversation thread.
fn same_thread(one: &Value, other: &Value) -> bool {
    let side = |entry: &Value| match entry.get("isSidechain") {
        None | Some(Value::Null) => Value::Bool(false),
        Some(value) => value.clone(),
    };
    side(one) == side(other) && one.get("agentId") == other.get("agentId")
}

/// Puts back the fragments of streamed assistant messages and the parallel tool results the chain
/// passes by, as Claude Code does when it resumes.
fn complete(table: &Table, chain: &mut Vec<usize>) {
    let nodes = &table.nodes;
    if !chain
        .iter()
        .any(|&node| kind(&nodes[node].entry) == "assistant")
    {
        return;
    }
    let mut fragments: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut owners: HashMap<&str, Owner> = HashMap::new();
    for (node, item) in nodes.iter().enumerate() {
        let Some(id) = message_id(&item.entry) else {
            continue;
        };
        fragments.entry(id).or_default().push(node);
        for tool in blocks(&item.entry, "tool_use").filter_map(|block| block["id"].as_str()) {
            match owners.get_mut(tool) {
                None => {
                    owners.insert(tool, Owner::One(id, node));
                }
                Some(Owner::One(owner_id, last)) if *owner_id == id => *last = node,
                Some(owner) => *owner = Owner::Contested,
            }
        }
    }
    let owner = |tool: &str| match owners.get(tool) {
        Some(Owner::One(_, node)) => Some(*node),
        _ => None,
    };
    let mut linked: HashMap<&str, Vec<usize>> = HashMap::new();
    for (result, item) in nodes.iter().enumerate() {
        let entry = &item.entry;
        if kind(entry) != "user"
            || !truthy(entry.get("parentUuid"))
            || blocks(entry, "tool_result").next().is_none()
        {
            continue;
        }
        let parent = entry["parentUuid"].as_str();
        let mut under = Vec::new();
        under.extend(parent);
        if let Some(source) = entry["sourceToolAssistantUUID"].as_str()
            && Some(source) != parent
            && let Some(node) = table.find(source)
            && same_thread(entry, &nodes[node].entry)
        {
            under.push(source);
        }
        for tool in result_ids(entry) {
            if let Some(node) = owner(tool)
                && same_thread(entry, &nodes[node].entry)
            {
                under.push(nodes[node].uuid.as_str());
            }
        }
        let mut listed = HashSet::new();
        for target in under {
            if listed.insert(target) {
                linked.entry(target).or_default().push(result);
            }
        }
    }
    let in_chain = chain.iter().copied().collect::<HashSet<_>>();
    let mut answered = chain
        .iter()
        .flat_map(|&node| result_ids(&nodes[node].entry))
        .collect::<HashSet<_>>();
    let mut added = HashSet::new();
    let mut handled = HashSet::new();
    for node in chain.clone() {
        let Some(id) = message_id(&nodes[node].entry) else {
            continue;
        };
        if !handled.insert(id) {
            continue;
        }
        let parts = &fragments[id];
        let mut missing = parts
            .iter()
            .copied()
            .filter(|part| !in_chain.contains(part) && !added.contains(part))
            .collect::<Vec<_>>();
        let part_ids = parts
            .iter()
            .map(|&part| nodes[part].uuid.as_str())
            .collect::<HashSet<_>>();
        let (mut direct, mut indirect) = (Vec::new(), Vec::new());
        let mut gathered = HashSet::new();
        for &part in parts {
            for &result in linked.get(nodes[part].uuid.as_str()).into_iter().flatten() {
                if in_chain.contains(&result) || added.contains(&result) || !gathered.insert(result)
                {
                    continue;
                }
                let parent = nodes[result].entry["parentUuid"].as_str();
                if parent.is_some_and(|parent| part_ids.contains(parent)) {
                    direct.push(result);
                } else {
                    indirect.push(result);
                }
            }
        }
        for &result in &direct {
            answered.extend(result_ids(&nodes[result].entry));
        }
        indirect.sort_unstable();
        for result in indirect {
            let accepted = result_ids(&nodes[result].entry).any(|tool| {
                !answered.contains(tool) && owner(tool).is_some_and(|node| parts.contains(&node))
            });
            if accepted {
                answered.extend(result_ids(&nodes[result].entry));
                direct.push(result);
            }
        }
        if missing.is_empty() && direct.is_empty() {
            continue;
        }
        let stamp = |node: &usize| nodes[*node].entry["timestamp"].as_str().unwrap_or_default();
        missing.sort_by(|one, other| stamp(one).cmp(stamp(other)));
        direct.sort_by(|one, other| stamp(one).cmp(stamp(other)));
        let Some(last) = chain
            .iter()
            .rposition(|&node| message_id(&nodes[node].entry) == Some(id))
        else {
            continue;
        };
        added.extend(missing.iter().chain(&direct).copied());
        chain.splice(last + 1..last + 1, missing.into_iter().chain(direct));
    }
}

// ---------------------------------------------------------------------------------------------
// Choosing what to copy up to an entry

const RESET_FIELDS: [&str; 9] = [
    "teamName",
    "agentName",
    "sessionKind",
    "slug",
    "sourceToolAssistantUUID",
    "summarizedTurnPromptUuids",
    "droppedPromptUuids",
    "sentAsUuid",
    "turnAttributionKey",
];

fn copy_up_to(kept: Vec<Value>, session: &str, up_to: &str) -> DaemonResult<Vec<Value>> {
    let target = locate(&kept, up_to)?.ok_or_else(|| {
        DaemonError::remote(format!("Message {up_to} not found in session {session}"))
    })?;
    let target_uuid = uuid_of(&kept[target]).to_owned();
    let mut slice = kept;
    slice.truncate(target + 1);
    let mut slice = before_compaction(slice);
    for entry in &mut slice {
        if is_real_compaction(entry)
            && anchor(entry).and_then(Value::as_str) == Some(target_uuid.as_str())
            && let Some(metadata) = entry["compactMetadata"].as_object_mut()
        {
            for key in ["preservedMessages", "preservedSegment", "postTokens"] {
                metadata.remove(key);
            }
        }
    }
    without_abandoned_branches(slice)
}

/// Index in `kept` of the entry to copy up to, preferring the chain a resume follows.
fn locate(kept: &[Value], up_to: &str) -> DaemonResult<Option<usize>> {
    let resume = Resume::of(kept)?;
    let nodes = &resume.table.nodes;
    let after = resume.chain.iter().map(|&node| nodes[node].first).max();
    let rest = after.map_or(0, |last| last + 1);
    let preferred = resume
        .chain
        .iter()
        .map(|&node| &nodes[node].entry)
        .chain(kept[rest..].iter())
        .collect::<Vec<_>>();
    let search = |list: &[&Value]| -> Option<String> {
        list.iter()
            .find(|entry| uuid_of(entry) == up_to)
            .or_else(|| {
                list.iter()
                    .find(|entry| queued_source(entry) == Some(up_to))
            })
            .map(|entry| uuid_of(entry).to_owned())
    };
    let found = search(&preferred).or_else(|| search(&kept.iter().collect::<Vec<_>>()));
    Ok(found.and_then(|uuid| kept.iter().position(|entry| uuid_of(entry) == uuid)))
}

/// Cuts a slice that would end inside a compaction back to the message the compaction continued
/// from.
fn before_compaction(slice: Vec<Value>) -> Vec<Value> {
    let from = slice
        .iter()
        .rposition(is_message)
        .map_or(0, |last| last + 1);
    let Some(boundary) = (from..slice.len()).find(|&index| is_real_compaction(&slice[index]))
    else {
        return slice;
    };
    let compaction = &slice[boundary];
    let before = &slice[..boundary];
    let mut wanted = HashSet::new();
    if !anchored_on_itself(compaction) {
        wanted.extend(preserved_ids(compaction));
        wanted.extend(compaction["logicalParentUuid"].as_str());
    }
    let kept_message = before
        .iter()
        .rposition(|entry| wanted.contains(uuid_of(entry)));
    let previous = before.iter().rposition(is_boundary);
    let mut summary = None;
    if let (Some(kept_message), Some(previous)) = (kept_message, previous) {
        let earlier = &before[previous];
        if !is_rewind(earlier)
            && preserved_ids(earlier).contains(&uuid_of(&before[kept_message]))
            && let Some(anchor) = anchor(earlier).and_then(Value::as_str)
        {
            summary = before.iter().rposition(|entry| uuid_of(entry) == anchor);
        }
    }
    let end = match kept_message.max(summary) {
        Some(last) => last + 1,
        None => boundary,
    };
    if slice[..end].iter().all(is_progress) {
        return slice;
    }
    let mut slice = slice;
    slice.truncate(end);
    slice
}

/// Leaves out the branches a resume of the copy would otherwise follow instead of the one that
/// ends at the slice's last entry.
fn without_abandoned_branches(slice: Vec<Value>) -> DaemonResult<Vec<Value>> {
    let Some(last) = slice.last() else {
        return Ok(slice);
    };
    let view = slice
        .iter()
        .map(|entry| {
            let mut entry = entry.clone();
            if let Some(fields) = entry.as_object_mut() {
                fields.insert("isSidechain".into(), Value::Bool(false));
                for field in RESET_FIELDS {
                    fields.remove(field);
                }
            }
            entry
        })
        .collect::<Vec<_>>();
    let mut end = Map::new();
    end.insert("type".into(), json!("system"));
    end.insert("uuid".into(), json!(Uuid::new_v4().to_string()));
    end.insert("parentUuid".into(), json!(uuid_of(last)));
    for key in ["sessionId", "timestamp"] {
        if let Some(value) = last.get(key) {
            end.insert(key.into(), value.clone());
        }
    }
    let end = Value::Object(end);
    let intended = Resume::of(view.iter().chain([&end]))?;
    let intended_ids = intended
        .uuids()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let Some(first_intended) = intended_ids.first() else {
        return Ok(slice);
    };
    let intended_set = intended_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    let table = Table::of(&slice);
    let start = table.nodes[table
        .find(first_intended)
        .expect("a chain entry is in the slice")]
    .first;
    let mut live = HashSet::new();
    let starts = std::iter::once(uuid_of(last)).chain(intended_ids.iter().map(String::as_str));
    for uuid in starts {
        let mut current = table.find(uuid);
        while let Some(node) = current {
            if !live.insert(node) {
                break;
            }
            current = table.parent(node);
        }
    }
    let droppable = |node: usize| !live.contains(&node) && table.nodes[node].first >= start;
    let mut left_out = HashSet::new();
    let leave_out = |from: usize, left_out: &mut HashSet<usize>| {
        let mut current = Some(from);
        while let Some(node) = current {
            if !droppable(node) || !left_out.insert(node) {
                break;
            }
            current = table.parent(node);
        }
        for entry in &slice {
            let child_of_left_out = entry["parentUuid"]
                .as_str()
                .and_then(|parent| table.find(parent))
                .is_some_and(|parent| left_out.contains(&parent));
            if child_of_left_out {
                left_out.insert(
                    table
                        .find(uuid_of(entry))
                        .expect("a slice entry is in its table"),
                );
            }
        }
    };
    for entry in slice.iter().filter(|entry| is_boundary(entry)) {
        let node = table
            .find(uuid_of(entry))
            .expect("a slice entry is in its table");
        let keeps_live = preserved_ids(entry)
            .into_iter()
            .any(|id| table.find(id).is_some_and(|kept| live.contains(&kept)));
        if droppable(node) && !keeps_live {
            leave_out(node, &mut left_out);
        }
    }
    loop {
        let remaining = view
            .iter()
            .filter(|entry| !left_out.contains(&table.find(uuid_of(entry)).expect("in table")));
        let resume = Resume::of(remaining)?;
        let chain = resume.uuids();
        if chain.len() == intended_ids.len() && chain.iter().all(|uuid| intended_set.contains(uuid))
        {
            break;
        }
        let leaf = resume
            .terminal
            .map(|leaf| {
                table
                    .find(&resume.table.nodes[leaf].uuid)
                    .expect("in table")
            })
            .filter(|&leaf| droppable(leaf));
        match leaf {
            Some(leaf) => leave_out(leaf, &mut left_out),
            None => break,
        }
    }
    let mut slice = slice;
    slice.retain(|entry| {
        !table
            .find(uuid_of(entry))
            .is_some_and(|node| left_out.contains(&node))
    });
    Ok(slice)
}

// ---------------------------------------------------------------------------------------------
// Writing the copied entries

/// The copied messages as the copy's lines.
fn rewrite(copied: &[Value], session: &str, fork_id: &str, now: &str) -> DaemonResult<Vec<Value>> {
    let mut new_ids: HashMap<&str, String> = HashMap::new();
    let mut lookup: HashMap<&str, &Value> = HashMap::new();
    for entry in copied {
        let uuid = uuid_of(entry);
        new_ids
            .entry(uuid)
            .or_insert_with(|| Uuid::new_v4().to_string());
        lookup.insert(uuid, entry);
    }
    let messages = copied
        .iter()
        .filter(|entry| !is_progress(entry))
        .collect::<Vec<_>>();
    if messages.is_empty() {
        return Err(no_messages(session));
    }
    let message_ids = messages
        .iter()
        .map(|entry| uuid_of(entry))
        .collect::<HashSet<_>>();
    let new_id = |id: &str| new_ids.get(id).cloned();
    let remap = |value: &mut Value| remap_messages(value, &message_ids, &new_ids);
    let count = messages.len();
    let mut lines = Vec::with_capacity(count);
    for (index, source) in messages.into_iter().enumerate() {
        let mut line = source.clone();
        let Some(fields) = line.as_object_mut() else {
            continue;
        };
        let uuid = uuid_of(source);
        fields.insert("uuid".into(), json!(new_ids[uuid]));
        fields.insert(
            "parentUuid".into(),
            written_parent(source, &lookup, &new_ids),
        );
        if let Some(logical) = fields.get_mut("logicalParentUuid")
            && !logical.is_null()
        {
            *logical = logical
                .as_str()
                .and_then(new_id)
                .map_or(Value::Null, Value::String);
        }
        fields.insert("sessionId".into(), json!(fork_id));
        if index + 1 == count {
            fields.insert("timestamp".into(), json!(now));
        }
        fields.insert("isSidechain".into(), Value::Bool(false));
        for field in RESET_FIELDS {
            fields.remove(field);
        }
        let requested = (kind(source) == "assistant")
            .then(|| {
                source["requestSessionId"]
                    .as_str()
                    .or_else(|| source["forkedFrom"]["sessionId"].as_str())
                    .or_else(|| source["sessionId"].as_str())
            })
            .flatten();
        match requested {
            Some(requested) => fields.insert("requestSessionId".into(), json!(requested)),
            None => fields.remove("requestSessionId"),
        };
        fields.insert(
            "forkedFrom".into(),
            json!({"sessionId": session, "messageUuid": uuid}),
        );
        if kind(source) == "system" && source["subtype"] == "model_refusal_fallback" {
            fields.insert("neutralizedByFork".into(), Value::Bool(true));
        }
        if kind(source) == "attachment"
            && source["attachment"]["type"] == "deferred_tools_record"
            && let Some(names) = source["attachment"]["nameOnlyAnnouncements"].as_array()
        {
            let names = names
                .iter()
                .filter_map(|name| name.as_str().and_then(new_id))
                .collect::<Vec<_>>();
            line["attachment"]["nameOnlyAnnouncements"] = json!(names);
        }
        if let Some(queued) = queued_source(source).and_then(new_id) {
            if kind(source) == "attachment" {
                line["attachment"]["source_uuid"] = json!(queued);
            } else {
                line["fold"]["command"]["source_uuid"] = json!(queued);
            }
        }
        if kind(source) == "system"
            && let Some(metadata) = line
                .get_mut("compactMetadata")
                .and_then(Value::as_object_mut)
            && ["preservedMessages", "preservedSegment", "runningTurnSends"]
                .iter()
                .any(|key| metadata.contains_key(*key))
        {
            metadata.remove("runningTurnSends");
            for (descriptor, keys) in [
                ("preservedMessages", ["anchorUuid", "uuids", "allUuids"]),
                ("preservedSegment", ["headUuid", "anchorUuid", "tailUuid"]),
            ] {
                if let Some(descriptor) =
                    metadata.get_mut(descriptor).and_then(Value::as_object_mut)
                {
                    for key in keys {
                        if let Some(value) = descriptor.get_mut(key) {
                            remap(value);
                        }
                    }
                }
            }
        }
        lines.push(line);
    }
    Ok(lines)
}

/// The written parent of a copied message: its nearest ancestor that is written, through progress
/// entries, which are not.
fn written_parent(
    source: &Value,
    lookup: &HashMap<&str, &Value>,
    new_ids: &HashMap<&str, String>,
) -> Value {
    let mut seen = HashSet::new();
    let mut parent = source.get("parentUuid");
    loop {
        if !truthy(parent) {
            return Value::Null;
        }
        let Some(id) = parent.and_then(Value::as_str) else {
            return Value::Null;
        };
        let Some(entry) = lookup.get(id) else {
            return Value::Null;
        };
        if !is_progress(entry) || !seen.insert(id) {
            return json!(new_ids[id]);
        }
        parent = entry.get("parentUuid");
    }
}

/// Replaces the uuids of copied messages in a value with their new IDs.
fn remap_messages(value: &mut Value, messages: &HashSet<&str>, new_ids: &HashMap<&str, String>) {
    match value {
        Value::Array(items) => {
            for item in items {
                remap_messages(item, messages, new_ids);
            }
        }
        Value::String(id) if messages.contains(id.as_str()) => {
            *id = new_ids[id.as_str()].clone();
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------------------------
// Session records

#[derive(Default)]
struct SessionState {
    suppressed: bool,
    atis: Option<String>,
    tools: Option<Vec<String>>,
    flow: Option<DataFlow>,
    /// An own compaction no data-flow snapshot came after.
    uncovered: bool,
    lineage: Option<Vec<Value>>,
    replacements: Vec<Value>,
    relocated: Option<String>,
}

impl SessionState {
    fn see_entry(&mut self, entry: &Value, session: &str) {
        if entry["sessionId"] == session && !truthy(entry.get("isSidechain")) && is_boundary(entry)
        {
            self.uncovered = true;
        }
    }

    fn fold(&mut self, record: &Value, session: &str) {
        let own = record["sessionId"] == session;
        match kind(record) {
            "history-suppression" => self.suppressed = true,
            "atis-latch" if own => {
                // An empty latch is a latch too, and replaces an earlier one.
                if let Some(atis) = record["atis"]
                    .as_str()
                    .filter(|atis| atis.bytes().all(|byte| (0x21..=0x7e).contains(&byte)))
                {
                    self.atis = Some(atis.to_owned());
                }
            }
            "tools-used" if own => {
                if let Some(tools) = record["tools"].as_array() {
                    self.tools = Some(
                        tools
                            .iter()
                            .filter_map(Value::as_str)
                            .filter(|tool| !tool.is_empty())
                            .map(str::to_owned)
                            .collect(),
                    );
                }
            }
            "data-flow-records" | "data-flow-incomplete"
                if own && record.get("agentId").is_none() =>
            {
                if kind(record) == "data-flow-records" && record["snapshot"] == true {
                    self.uncovered = false;
                }
                self.flow.get_or_insert_with(DataFlow::default).fold(record);
            }
            "derived-from" if own => self.fold_lineage(record),
            "content-replacement" if own => {
                if let Some(replacements) = record["replacements"].as_array() {
                    self.replacements
                        .extend(replacements.iter().filter(|item| item.is_object()).cloned());
                }
            }
            "relocated" if own => {
                if let Some(cwd) = record["relocatedCwd"]
                    .as_str()
                    .filter(|cwd| !cwd.is_empty())
                {
                    self.relocated = Some(cwd.to_owned());
                }
            }
            _ => {}
        }
    }

    fn fold_lineage(&mut self, record: &Value) {
        let sessions = record["sessions"].as_array().filter(|_| record["v"] == 1);
        let valid = sessions
            .into_iter()
            .flatten()
            .filter_map(lineage_entry)
            .collect::<Vec<_>>();
        let lost = sessions.is_none_or(|sessions| sessions.len() != valid.len());
        if lost {
            let mut lineage = self.lineage.take().unwrap_or_default();
            lineage.extend(valid);
            self.lineage = Some(deduplicated(lineage));
            self.flow.get_or_insert_with(DataFlow::default).incomplete = true;
        } else {
            self.lineage = Some(deduplicated(valid));
        }
    }

    /// The records written after the copied messages, but before the title.
    fn records(&self, entries: &[Value], session: &str, fork_id: &str, now: &str) -> Vec<Value> {
        let mut lines = Vec::new();
        if !self.replacements.is_empty() {
            lines.push(json!({
                "type": "content-replacement",
                "sessionId": fork_id,
                "replacements": self.replacements,
                "uuid": Uuid::new_v4().to_string(),
                "timestamp": now,
            }));
        }
        if let Some(atis) = &self.atis {
            lines.push(json!({"type": "atis-latch", "sessionId": fork_id, "atis": atis}));
        }
        if let Some(tools) = &self.tools {
            lines.push(json!({"type": "tools-used", "sessionId": fork_id, "tools": tools}));
        }
        if let Some(flow) = &self.flow {
            lines.push(json!({
                "type": "data-flow-records",
                "v": 1,
                "sessionId": fork_id,
                "records": flow.records.iter().map(FlowRecord::value).collect::<Vec<_>>(),
                "snapshot": true,
            }));
            if flow.incomplete {
                lines.push(json!({"type": "data-flow-incomplete", "v": 1, "sessionId": fork_id}));
            }
        }
        if self.flow.is_some() || self.lineage.is_some() {
            let mut sessions = self.lineage.clone().unwrap_or_default();
            for entry in entries {
                // A session the lineage already names, by whatever way, is not named again.
                if let Some(earlier) = clean(&entry["forkedFrom"]["sessionId"])
                    && !sessions.iter().any(|known| known["id"] == earlier)
                {
                    sessions
                        .push(json!({"type": "claude_code_session", "id": earlier, "via": "fork"}));
                }
            }
            sessions.push(json!({"type": "claude_code_session", "id": session, "via": "fork"}));
            lines.push(json!({
                "type": "derived-from",
                "v": 1,
                "sessionId": fork_id,
                "sessions": deduplicated(sessions),
            }));
        }
        if let Some(cwd) = &self.relocated {
            lines.push(json!({"type": "relocated", "sessionId": fork_id, "relocatedCwd": cwd}));
        }
        lines
    }
}

fn deduplicated(items: Vec<Value>) -> Vec<Value> {
    let mut kept: Vec<Value> = Vec::with_capacity(items.len());
    for item in items {
        if !kept.contains(&item) {
            kept.push(item);
        }
    }
    kept
}

/// A string of 1 to 256 UTF-16 units without control characters.
fn clean(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| {
        let units = text.encode_utf16().count();
        (1..=256).contains(&units) && !text.chars().any(|c| c < ' ' || c == '\u{7f}')
    })
}

/// A key that must be there, holding a clean string or `null`.
fn clean_or_null(value: Option<&Value>) -> Option<Value> {
    match value? {
        Value::Null => Some(Value::Null),
        value => clean(value).map(|text| json!(text)),
    }
}

const VIAS: [&str; 12] = [
    "clear",
    "fork",
    "branch",
    "background",
    "cloud",
    "teleport",
    "teammate",
    "launch",
    "subprocess",
    "resume",
    "import",
    "compact",
];

/// A session this one derives from, with only the keys the lineage keeps.
fn lineage_entry(entry: &Value) -> Option<Value> {
    let via = entry["via"].as_str().filter(|via| VIAS.contains(via))?;
    let id = match entry["type"].as_str()? {
        "claude_code_session" => json!(clean(&entry["id"])?),
        // An unknown session may leave its ID out; it is written as `null`.
        "unknown" if entry.get("id").is_none_or(Value::is_null) => Value::Null,
        _ => return None,
    };
    let mut kept = json!({"type": entry["type"], "id": id, "via": via});
    if let Some(started) = clean(&entry["started"]) {
        kept["started"] = json!(started);
    }
    Some(kept)
}

#[derive(Default)]
struct DataFlow {
    records: Vec<FlowRecord>,
    incomplete: bool,
}

enum FlowRecord {
    Tool { value: Value, identity: Value },
    Response { id: String, value: Value },
}

impl FlowRecord {
    fn value(&self) -> &Value {
        match self {
            FlowRecord::Tool { value, .. } | FlowRecord::Response { value, .. } => value,
        }
    }
}

/// A validated incoming record: a tool record, or a response with the responses it lists.
enum Incoming {
    Tool(Value, Value),
    Response(String, Value, Vec<String>),
}

impl DataFlow {
    fn fold(&mut self, record: &Value) {
        if kind(record) == "data-flow-incomplete" {
            self.incomplete = true;
            return;
        }
        let Some(items) = record["records"].as_array().filter(|_| record["v"] == 1) else {
            self.incomplete = true;
            return;
        };
        let mut incoming = Vec::new();
        for item in items {
            match validate_flow(item) {
                Some(item) => incoming.push(item),
                None => self.incomplete = true,
            }
        }
        let snapshot = record["snapshot"] == true;
        let split = self
            .records
            .iter()
            .rposition(|record| matches!(record, FlowRecord::Tool { .. }))
            .map_or(0, |last| last + 1);
        let trailing = self.records.split_off(split);
        let mut responses = if snapshot { Vec::new() } else { trailing };
        let mut tools = Vec::new();
        for item in incoming {
            match item {
                Incoming::Response(id, value, listed) => {
                    responses.retain(|response| {
                        !matches!(response, FlowRecord::Response { id, .. } if listed.contains(id))
                    });
                    let response = FlowRecord::Response {
                        id: id.clone(),
                        value,
                    };
                    match responses.iter().position(
                        |existing| matches!(existing, FlowRecord::Response { id: other, .. } if *other == id),
                    ) {
                        Some(index) => responses[index] = response,
                        None => responses.push(response),
                    }
                }
                Incoming::Tool(value, identity) => tools.push((value, identity)),
            }
        }
        if snapshot {
            self.records.clear();
            for (value, identity) in tools {
                if !self.has_tool(&identity) {
                    self.records.push(FlowRecord::Tool { value, identity });
                }
            }
        } else {
            for (value, identity) in tools {
                let existing = self.records.iter_mut().find_map(|record| match record {
                    FlowRecord::Tool {
                        value: existing,
                        identity: other,
                    } if *other == identity => Some(existing),
                    _ => None,
                });
                match existing {
                    Some(existing) => {
                        if existing["carried"] == true && value["carried"] != true {
                            *existing = value;
                        } else if value["no_message"] == true && existing["no_message"] != true {
                            existing["no_message"] = Value::Bool(true);
                        }
                    }
                    None => self.records.push(FlowRecord::Tool { value, identity }),
                }
            }
        }
        self.records.extend(responses);
    }

    fn has_tool(&self, identity: &Value) -> bool {
        self.records
            .iter()
            .any(|record| matches!(record, FlowRecord::Tool { identity: other, .. } if other == identity))
    }
}

/// `msg_`, optionally `staging_` or `local_`, then 1 to 64 ASCII letters or digits.
fn is_response_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("msg_") else {
        return false;
    };
    let body = |text: &str| {
        (1..=64).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
    };
    body(rest)
        || ["staging_", "local_"]
            .iter()
            .any(|prefix| rest.strip_prefix(prefix).is_some_and(body))
}

fn validate_flow(item: &Value) -> Option<Incoming> {
    let fields = item.as_object()?;
    if let Some(id) = fields.get("response_id") {
        let id = id.as_str().filter(|id| is_response_id(id))?;
        let mut value = json!({"response_id": id});
        if let Some(by) = clean(&item["mark_sent_by"]) {
            value["mark_sent_by"] = json!(by);
        }
        let listed = item["listed"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| is_response_id(id))
            .map(str::to_owned)
            .collect();
        return Some(Incoming::Response(id.to_owned(), value, listed));
    }
    let mut value = Map::new();
    if let Some(name) = item["tool_name"].as_str() {
        value.insert("tool_name".into(), json!(name));
    }
    let tool_use_id = clean(&item["tool_use_id"]);
    let event_id = clean(&item["event_id"]);
    if tool_use_id.is_none() && event_id.is_none() {
        return None;
    }
    if let Some(id) = tool_use_id {
        value.insert("tool_use_id".into(), json!(id));
        value.entry("tool_name").or_insert(json!(""));
    }
    if let Some(id) = event_id {
        value.insert("event_id".into(), json!(id));
    }
    if let Some(index) = fields.get("inner_call_index") {
        let index = index
            .as_f64()
            .filter(|index| index.fract() == 0.0 && (0.0..2_147_483_648.0).contains(index))?;
        value.insert("inner_call_index".into(), json!(index as u32));
    }
    for flag in ["no_message", "implicit", "carried"] {
        if item[flag] == true {
            value.insert(flag.into(), Value::Bool(true));
        }
    }
    if let Some(server) = fields.get("server") {
        value.insert(
            "server".into(),
            flow_server(server).unwrap_or_else(|| json!({"type": "unknown"})),
        );
    }
    if let Some(name) = clean(&item["mcp_tool_name"]) {
        value.insert("mcp_tool_name".into(), json!(name));
    }
    if let Some(source) = fields.get("source") {
        let kind = clean(&source["type"])?;
        let id = clean_or_null(source.get("id"))?;
        value.insert("source".into(), json!({"type": kind, "id": id}));
    }
    if let Some(touched) = fields.get("touched") {
        let kind = touched["kind"]
            .as_str()
            .filter(|kind| ["artifact", "memory", "session"].contains(kind))?;
        let action = touched["action"]
            .as_str()
            .filter(|action| ["read", "write", "copy"].contains(action))?;
        let id = clean_or_null(touched.get("id"))?;
        let mut kept = json!({"kind": kind, "id": id, "action": action});
        if touched.get("to").is_some() {
            kept["to"] = json!(clean(&touched["to"])?);
        }
        value.insert("touched".into(), kept);
    }
    let value = Value::Object(value);
    let identity = flow_identity(&value);
    Some(Incoming::Tool(value, identity))
}

/// What makes two tool records the same record when they are merged.
fn flow_identity(record: &Value) -> Value {
    let call = if record["tool_use_id"].is_string() {
        if record.get("inner_call_index").is_none() {
            json!(["tool", record["tool_use_id"]])
        } else {
            json!([
                "tool",
                record["tool_use_id"],
                record["inner_call_index"],
                record["tool_name"]
            ])
        }
    } else {
        // An event without a tool name is the same event as one whose name is empty.
        json!([
            "event",
            record["event_id"],
            record["tool_name"].as_str().unwrap_or_default(),
            record["inner_call_index"]
        ])
    };
    let source = &record["source"];
    let touched = &record["touched"];
    json!([
        call,
        source.get("type"),
        source.get("id"),
        touched.get("kind"),
        touched.get("id"),
        touched.get("action"),
        touched.get("to"),
    ])
}

fn flow_server(server: &Value) -> Option<Value> {
    match server["type"].as_str()? {
        "anthropic" => Some(json!({"type": "anthropic", "id": clean(&server["id"])?})),
        "claude_ai_connector" => {
            let id = clean(&server["id"])?;
            let directory = clean_or_null(server.get("directory_id"))?;
            let id = connector_uuid(id).unwrap_or_else(|| id.to_owned());
            Some(json!({"type": "claude_ai_connector", "id": id, "directory_id": directory}))
        }
        "client_configured" => {
            let transport = server["transport"]
                .as_str()
                .filter(|transport| ["stdio", "http", "in_process"].contains(transport))?;
            let mut kept = json!({"type": "client_configured", "transport": transport});
            if server.get("plugin_id_hash").is_some() {
                kept["plugin_id_hash"] = json!(clean(&server["plugin_id_hash"])?);
            }
            Some(kept)
        }
        _ => None,
    }
}

/// A tagged connector ID (`<prefix>_01` and 22 base58 characters) as the UUID its 128 bits are.
fn connector_uuid(id: &str) -> Option<String> {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let (_, tail) = id.rsplit_once('_')?;
    let digits = tail
        .strip_prefix("01")
        .filter(|digits| digits.len() == 22)?;
    let mut number: u128 = 0;
    for byte in digits.bytes() {
        let digit = ALPHABET.iter().position(|letter| *letter == byte)?;
        number = number.checked_mul(58)?.checked_add(digit as u128)?;
    }
    Some(Uuid::from_u128(number).hyphenated().to_string())
}

// ---------------------------------------------------------------------------------------------
// Branch titles

const TITLE_WINDOW: u64 = 64 * 1024;

/// The title Claude Code's `/branch` gives a branch of the session in `transcript`.
pub(super) fn branch_title(transcript: &Path) -> DaemonResult<String> {
    let text = match std::fs::read_to_string(transcript) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    let base = branch_base(&text);
    let titles = transcript.parent().map(project_titles).unwrap_or_default();
    let first = format!("{base} (Branch)");
    let lower = first.to_lowercase();
    if !titles.iter().any(|titles| {
        titles
            .shown()
            .is_some_and(|shown| shown.to_lowercase() == lower)
    }) {
        return Ok(first);
    }
    let prefix = format!("{base} (branch").to_lowercase();
    let mut taken = HashSet::from([1_u64]);
    for titles in &titles {
        if !titles
            .shown()
            .is_some_and(|shown| shown.to_lowercase().contains(&prefix))
        {
            continue;
        }
        let number = titles
            .custom
            .as_deref()
            .and_then(|custom| custom.strip_prefix(&format!("{base} (Branch ")))
            .and_then(|rest| rest.strip_suffix(')'))
            .filter(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|digits| digits.parse::<u64>().ok());
        taken.extend(number);
    }
    let number = (2..).find(|number| !taken.contains(number)).unwrap_or(2);
    Ok(format!("{base} (Branch {number})"))
}

/// The text a branch title starts from: the first prompt shown, else the first command run.
fn branch_base(text: &str) -> String {
    let mut command = None;
    let mut prompt = None;
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry @ Value::Object(_)) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        prompt = shown_prompt(&entry, &mut |name| {
            command.get_or_insert_with(|| name.to_owned());
        });
        if prompt.is_some() {
            break;
        }
    }
    let base = prompt.or(command).unwrap_or_default();
    let base = base.split_whitespace().collect::<Vec<_>>().join(" ");
    let base = cut_units(&base, 100).0.trim_end();
    if base.is_empty() {
        "Branched conversation".to_owned()
    } else {
        base.to_owned()
    }
}

/// The titles one session of the project has.
#[derive(Default)]
struct SessionTitles {
    custom: Option<String>,
    ai: Option<String>,
}

impl SessionTitles {
    fn shown(&self) -> Option<&str> {
        self.custom.as_deref().or(self.ai.as_deref())
    }
}

fn project_titles(folder: &Path) -> Vec<SessionTitles> {
    let Ok(listing) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    listing
        .flatten()
        .map(|item| item.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "jsonl")
        })
        .filter_map(|path| session_titles(folder, &path))
        .collect()
}

fn session_titles(folder: &Path, path: &Path) -> Option<SessionTitles> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let mut tail = Vec::new();
    file.seek(SeekFrom::Start(size.saturating_sub(TITLE_WINDOW)))
        .ok()?;
    (&mut file).take(TITLE_WINDOW).read_to_end(&mut tail).ok()?;
    let head = if size > TITLE_WINDOW {
        let mut head = Vec::new();
        file.seek(SeekFrom::Start(0)).ok()?;
        file.take(TITLE_WINDOW).read_to_end(&mut head).ok()?;
        window_titles(&String::from_utf8_lossy(&head))
    } else {
        (None, None)
    };
    let tail = window_titles(&String::from_utf8_lossy(&tail));
    let stored = || {
        let stem = path.file_stem()?;
        let bytes = std::fs::read(folder.join(stem).join("custom-title.json")).ok()?;
        let record = serde_json::from_slice::<Value>(&bytes).ok()?;
        title_text(&record["customTitle"])
    };
    Some(SessionTitles {
        custom: tail.0.or_else(stored).or(head.0),
        ai: tail.1.or(head.1),
    })
}

/// The last custom title and AI title a window of a transcript has.
fn window_titles(text: &str) -> (Option<String>, Option<String>) {
    let (mut custom, mut ai) = (None, None);
    for line in text.split('\n') {
        if !(line.contains("\"custom-title\"") || line.contains("\"ai-title\"")) {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match kind(&record) {
            "custom-title" => {
                if let Some(title) = title_text(&record["customTitle"]) {
                    custom = Some(title);
                }
            }
            "ai-title" => {
                if let Some(title) = title_text(&record["aiTitle"]) {
                    ai = Some(title);
                }
            }
            _ => {}
        }
    }
    (custom, ai)
}

fn title_text(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
}

/// The longest start of `text` that fits in `limit` UTF-16 units without splitting a character,
/// and whether anything was cut.
fn cut_units(text: &str, limit: usize) -> (&str, bool) {
    let mut units = 0;
    for (index, character) in text.char_indices() {
        units += character.len_utf16();
        if units > limit {
            return (&text[..index], true);
        }
    }
    (text, false)
}

// ---------------------------------------------------------------------------------------------
// Prompts the conversation shows

/// The text the conversation shows for `entry` when it is a prompt a person typed. Reports to
/// `on_command` the name of each slash command the entry ran.
pub(crate) fn shown_prompt(entry: &Value, on_command: &mut dyn FnMut(&str)) -> Option<String> {
    if kind(entry) != "user" {
        return None;
    }
    if ["isSidechain", "isMeta", "isCompactSummary"]
        .iter()
        .any(|flag| entry[*flag] == true)
    {
        return None;
    }
    let content = &entry["message"]["content"];
    let texts: Vec<&str> = match content {
        Value::String(text) => vec![text],
        Value::Array(items) => {
            if items.iter().any(|item| item["type"] == "tool_result") {
                return None;
            }
            items
                .iter()
                .filter(|item| item["type"] == "text")
                .filter_map(|item| item["text"].as_str())
                .collect()
        }
        _ => Vec::new(),
    };
    for text in texts {
        let text = unwrap_pasted(text).replace('\n', " ");
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        if let Some(name) = between(text, "<command-name>", "</command-name>") {
            on_command(name);
            continue;
        }
        if let Some(input) = between(text, "<bash-input>", "</bash-input>") {
            return Some(format!("! {}", input.trim()));
        }
        if (text.starts_with("[Request interrupted by user") && text.contains(']'))
            || starts_with_cli_tag(text)
        {
            continue;
        }
        return Some(match cut_units(text, 200) {
            (start, true) => format!("{}…", start.trim()),
            (whole, false) => whole.to_owned(),
        });
    }
    None
}

/// The text between the first `open` and the first `close` after it.
fn between<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let length = text[start..].find(close)?;
    Some(&text[start..start + length])
}

/// Whether `text` starts with a tag Claude Code generates, such as `<local-command-stdout>`.
fn starts_with_cli_tag(text: &str) -> bool {
    let mut characters = text.chars();
    if characters.next() != Some('<') || !characters.next().is_some_and(|c| c.is_ascii_lowercase())
    {
        return false;
    }
    for character in characters {
        if !(character.is_ascii_alphanumeric() || character == '_' || character == '-') {
            return character.is_whitespace() || character == '>';
        }
    }
    false
}

/// Puts pasted text back in place of its `<pasted_content id="…">` wrapper.
fn unwrap_pasted(text: &str) -> String {
    const OPEN: &str = "<pasted_content id=\"";
    let mut unwrapped = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(OPEN) {
        unwrapped.push_str(&rest[..at]);
        let after = &rest[at + OPEN.len()..];
        let id_length = after
            .bytes()
            .take_while(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            .count();
        let wrapped = (id_length > 0).then(|| &after[..id_length]).and_then(|id| {
            let body = after[id_length..].strip_prefix("\">")?;
            let close = format!("</pasted_content id=\"{id}\">");
            let end = body.find(&close)?;
            Some((&body[..end], &body[end + close.len()..]))
        });
        match wrapped {
            Some((body, remainder)) => {
                unwrapped.push_str(body);
                rest = remainder;
            }
            None => {
                unwrapped.push('<');
                rest = &rest[at + 1..];
            }
        }
    }
    unwrapped.push_str(rest);
    unwrapped
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let path = std::env::temp_dir().join(format!("stoa-claude-fork-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn jsonl(text: &str) -> Vec<Value> {
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    /// Names what differs between two forks of the same source: the copy's session ID, the new IDs
    /// and the fork times.
    fn normalise(lines: &[Value], source: &str) -> Vec<Value> {
        let mut names = HashMap::new();
        let mut times = HashSet::new();
        let last_copied = lines
            .iter()
            .rposition(|line| line.get("forkedFrom").is_some());
        for (index, line) in lines.iter().enumerate() {
            if let Some(id) = line["sessionId"].as_str() {
                names.insert(id.to_owned(), "fork".to_owned());
            }
            if let Some(id) = line["uuid"].as_str() {
                let name = match line["forkedFrom"]["messageUuid"].as_str() {
                    Some(from) => format!("copy of {from}"),
                    None => format!("record {}", kind(line)),
                };
                names.insert(id.to_owned(), name);
            }
            if line.get("forkedFrom").is_none() || Some(index) == last_copied {
                for key in ["timestamp", "ts"] {
                    if let Some(time) = line[key].as_str() {
                        times.insert(time.to_owned());
                    }
                }
            }
        }
        fn rename(
            value: &Value,
            names: &HashMap<String, String>,
            times: &HashSet<String>,
            source: &str,
        ) -> Value {
            match value {
                Value::String(text) if times.contains(text) => json!("now"),
                Value::String(text) => match names.get(text) {
                    Some(name) => json!(name),
                    None if Uuid::parse_str(text).is_ok() && !source.contains(text.as_str()) => {
                        json!("fresh")
                    }
                    None => value.clone(),
                },
                Value::Array(items) => Value::Array(
                    items
                        .iter()
                        .map(|item| rename(item, names, times, source))
                        .collect(),
                ),
                Value::Object(fields) => Value::Object(
                    fields
                        .iter()
                        .map(|(key, item)| (key.clone(), rename(item, names, times, source)))
                        .collect(),
                ),
                _ => value.clone(),
            }
        }
        lines
            .iter()
            .map(|line| rename(line, &names, &times, source))
            .collect()
    }

    /// Forks `source` as the session's transcript in a fresh folder and returns the copy's lines.
    fn fork_text(
        source: &str,
        session: &str,
        up_to: Option<&str>,
        title: Option<&str>,
    ) -> DaemonResult<Vec<Value>> {
        let folder = folder();
        let transcript = folder.join(format!("{session}.jsonl"));
        std::fs::write(&transcript, source).unwrap();
        let copy = fork(&transcript, session, up_to, title)?;
        let written = std::fs::read_to_string(folder.join(format!("{copy}.jsonl"))).unwrap();
        assert_eq!(std::fs::read_to_string(&transcript).unwrap(), source);
        std::fs::remove_dir_all(folder).unwrap();
        Ok(jsonl(&written))
    }

    #[test]
    fn fixture_requests_match_the_recorded_copies() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/test-fixtures/claude-fork");
        let mut cases = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|item| item.path())
            .filter(|path| path.is_dir())
            .collect::<Vec<_>>();
        cases.sort();
        let mut ran = 0;
        let mut failures = Vec::new();
        for case in cases {
            let source = std::fs::read_to_string(case.join("source.jsonl")).unwrap();
            let session = jsonl(&source)
                .into_iter()
                .find(|line| line["type"] == "user")
                .and_then(|line| line["sessionId"].as_str().map(str::to_owned))
                .unwrap();
            let requests: Vec<Value> =
                serde_json::from_slice(&std::fs::read(case.join("cases.json")).unwrap()).unwrap();
            for request in requests {
                ran += 1;
                let name = request["name"].as_str().unwrap();
                let label = format!("{}/{name}", case.file_name().unwrap().to_string_lossy());
                let up_to = request["upToMessageId"].as_str();
                let title = request["title"].as_str();
                let result = fork_text(&source, &session, up_to, title);
                let error_file = case.join("expected").join(format!("{name}.error.txt"));
                if let Ok(expected) = std::fs::read_to_string(&error_file) {
                    match result {
                        Err(_) if expected.starts_with("undefined is not an object") => {}
                        Err(error) if error.to_string() == expected => {}
                        other => {
                            failures.push(format!("{label}: expected {expected:?}, got {other:?}"))
                        }
                    }
                    continue;
                }
                let expected_text =
                    std::fs::read_to_string(case.join("expected").join(format!("{name}.jsonl")))
                        .unwrap();
                let expected = jsonl(&expected_text)
                    .into_iter()
                    .filter(|line| title.is_some() || line["type"] != "custom-title")
                    .collect::<Vec<_>>();
                let actual = match result {
                    Ok(actual) => actual,
                    Err(error) => {
                        failures.push(format!("{label}: failed with {error}"));
                        continue;
                    }
                };
                let (expected, actual) =
                    (normalise(&expected, &source), normalise(&actual, &source));
                let differing = expected
                    .iter()
                    .zip(&actual)
                    .position(|(expected, actual)| expected != actual);
                if let Some(line) = differing {
                    failures.push(format!(
                        "{label}: line {line} differs\nexpected {}\n  actual {}",
                        expected[line], actual[line]
                    ));
                } else if expected.len() != actual.len() {
                    failures.push(format!(
                        "{label}: expected {} lines, got {}",
                        expected.len(),
                        actual.len()
                    ));
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n\n"));
        assert!(ran >= 100, "only {ran} fixture requests ran");
    }

    #[test]
    fn a_copy_ending_on_progress_brings_along_the_other_half_of_a_streamed_reply() {
        let session = "5e550099-0000-4000-8000-000000005e55";
        let line = |uuid: &str, parent: Option<&str>, kind: &str, extra: Value, second: u32| {
            let mut line = json!({
                "type": kind,
                "uuid": uuid,
                "parentUuid": parent,
                "sessionId": session,
                "timestamp": format!("2026-11-20T09:00:0{second}.000Z"),
            });
            line.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            line.to_string()
        };
        let fragment = |tool: &str| {
            json!({"message": {"id": "msg_01X", "role": "assistant", "content": [
                {"type": "tool_use", "id": tool, "name": "Read", "input": {}}
            ]}})
        };
        let source = [
            line(
                "u1",
                None,
                "user",
                json!({"message": {"role": "user", "content": "Read both files."}}),
                1,
            ),
            line("a2", Some("u1"), "assistant", fragment("toolu_A"), 2),
            line("a3", Some("u1"), "assistant", fragment("toolu_B"), 3),
            line("p4", Some("a2"), "progress", json!({"data": {}}), 4),
        ]
        .join("\n");
        let copied = fork_text(&source, session, Some("p4"), None)
            .unwrap()
            .iter()
            .map(|line| {
                line["forkedFrom"]["messageUuid"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(copied, ["u1", "a2", "a3"]);
    }

    #[test]
    fn a_transcript_not_named_for_its_session_is_refused_and_the_copy_is_private() {
        let folder = folder();
        let session = "5e550098-0000-4000-8000-000000005e55";
        let transcript = folder.join(format!("{session}.jsonl"));
        std::fs::write(
            &transcript,
            json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":session,"message":{"content":"hi"}})
                .to_string(),
        )
        .unwrap();
        for (path, id) in [
            (folder.join("other.jsonl"), session),
            (transcript.clone(), "not-a-session"),
            (PathBuf::from(format!("{session}.jsonl")), session),
        ] {
            assert!(matches!(
                fork(&path, id, None, None),
                Err(DaemonError::Said(_))
            ));
        }
        let copy = fork(&transcript, session, None, Some("  ")).unwrap();
        let written = folder.join(format!("{copy}.jsonl"));
        let lines = jsonl(&std::fs::read_to_string(&written).unwrap());
        assert_eq!(lines.len(), 1, "a blank title writes no title record");
        assert_eq!(lines[0]["sessionId"], copy.as_str());
        let time = lines[0]["timestamp"].as_str().unwrap();
        assert!(
            time.len() == 24 && time.ends_with('Z') && time.as_bytes()[19] == b'.',
            "{time}"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&written).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_connector_id_becomes_the_uuid_its_bits_are_unless_it_overflows() {
        assert_eq!(
            connector_uuid("mcpsrv_01ABCDEFGHJKLMNPQRSTUVWX").as_deref(),
            Some("4a4e9835-3558-ae4e-e82f-c983245b7098")
        );
        assert_eq!(connector_uuid("mcpsrv_01zzzzzzzzzzzzzzzzzzzzzz"), None);
        assert_eq!(connector_uuid("mcpsrv_02ABCDEFGHJKLMNPQRSTUVWX"), None);
    }

    /// The records a whole copy of a one-prompt session followed by `records` ends with.
    fn trailing_records(records: &[Value]) -> Vec<Value> {
        let session = "5e550096-0000-4000-8000-000000005e55";
        let mut lines = vec![
            json!({"type":"user","uuid":"u1","parentUuid":null,"sessionId":session,"message":{"content":"hi"}}),
        ];
        lines.extend(records.iter().map(|record| {
            let mut record = record.clone();
            record["sessionId"] = json!(session);
            record
        }));
        let text = lines
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        copy(text.as_bytes(), session, None, None, "copy")
            .unwrap()
            .into_iter()
            .filter(|line| line.get("forkedFrom").is_none())
            .collect()
    }

    #[test]
    fn an_empty_latch_replaces_the_one_before_it() {
        let records = trailing_records(&[
            json!({"type": "atis-latch", "atis": "A"}),
            json!({"type": "atis-latch", "atis": ""}),
        ]);
        assert_eq!(
            records,
            [json!({"type": "atis-latch", "sessionId": "copy", "atis": ""})]
        );
    }

    #[test]
    fn an_unknown_origin_without_an_id_is_kept_with_a_null_id() {
        let records = trailing_records(&[json!({
            "type": "derived-from",
            "v": 1,
            "sessions": [{"type": "unknown", "via": "import"}],
        })]);
        assert_eq!(
            records,
            [json!({
                "type": "derived-from",
                "v": 1,
                "sessionId": "copy",
                "sessions": [
                    {"type": "unknown", "id": null, "via": "import"},
                    {"type": "claude_code_session", "id": "5e550096-0000-4000-8000-000000005e55", "via": "fork"},
                ],
            })],
            "no data-flow record says the flow is incomplete"
        );
    }

    #[test]
    fn an_event_with_no_tool_name_and_one_with_an_empty_name_are_one_event() {
        let records = trailing_records(&[json!({
            "type": "data-flow-records",
            "v": 1,
            "snapshot": true,
            "records": [{"event_id": "evt_1"}, {"event_id": "evt_1", "tool_name": ""}],
        })]);
        assert_eq!(records[0]["records"], json!([{"event_id": "evt_1"}]));
        assert_eq!(records.len(), 2, "{records:?}");
    }

    fn prompt(content: Value) -> String {
        json!({"type": "user", "message": {"role": "user", "content": content}}).to_string()
    }

    #[test]
    fn branch_names_come_from_the_first_visible_prompt_or_command() {
        let entries = [
            prompt(json!("<command-name>/model</command-name>")),
            json!({"type": "user", "isMeta": true, "message": {"content": "Caveat"}}).to_string(),
            prompt(json!([{"type": "tool_result", "tool_use_id": "t", "content": "ok"}])),
            prompt(json!("<local-command-stdout>ok</local-command-stdout>")),
            prompt(json!("[Request interrupted by user]")),
            prompt(json!([{"type": "text", "text": "  fix   the\nbug  "}])),
        ];
        assert_eq!(branch_base(&entries.join("\n")), "fix the bug");
        assert_eq!(branch_base(&entries[0]), "/model");
        assert_eq!(branch_base(""), "Branched conversation");
        assert_eq!(
            branch_base(&prompt(json!("<bash-input> ls -la </bash-input>"))),
            "! ls -la"
        );
        assert_eq!(
            branch_base(&prompt(json!(
                "see <pasted_content id=\"a1\">pasted body</pasted_content id=\"a1\"> here"
            ))),
            "see pasted body here"
        );
        let long = format!("{}😀{}", "a".repeat(99), "b".repeat(300));
        assert_eq!(branch_base(&prompt(json!(long))), "a".repeat(99));
        let mut commands = Vec::new();
        let shown = shown_prompt(&serde_json::from_str(&entries[0]).unwrap(), &mut |name| {
            commands.push(name.to_owned())
        });
        assert_eq!((shown, commands), (None, vec!["/model".to_owned()]));
    }

    #[test]
    fn branch_names_count_up_past_titles_already_used() {
        let folder = folder();
        let session = "5e550097-0000-4000-8000-000000005e55";
        let transcript = folder.join(format!("{session}.jsonl"));
        std::fs::write(&transcript, prompt(json!("fix it"))).unwrap();
        assert_eq!(branch_title(&transcript).unwrap(), "fix it (Branch)");
        for (name, title) in [("a", "fix it (Branch)"), ("b", "fix it (Branch 2)")] {
            std::fs::write(
                folder.join(format!("{name}.jsonl")),
                json!({"type": "custom-title", "customTitle": title, "sessionId": name})
                    .to_string(),
            )
            .unwrap();
        }
        assert_eq!(branch_title(&transcript).unwrap(), "fix it (Branch 3)");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
