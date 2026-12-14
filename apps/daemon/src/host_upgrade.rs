//! Host versions reported to the Server, and the automatic Agent Host handover.
//!
//! `stoa daemon upgrade` only swaps the Daemon; the Hosts keep running so their sessions
//! survive. Each Host reports a behavior generation, and this Daemon ships its own. The Daemon
//! keeps up to `crate::config::AGENT_HOST_SLOTS` Agent Host slots (`crate::agent::handover`).
//! When none runs its generation, it puts this binary into a slot that runs no Pane, one of the
//! first `KEPT_SLOTS` before any other, and starts new sessions there. The Panes of the older
//! wire-compatible Hosts move to it once their agent's process has ended. An older Host is refreshed, or its
//! extra slot removed, as soon as its last Pane has left, which ends the older process. No
//! running agent is touched and the Daemon does not restart. Until the new Host runs, the Daemon
//! keeps using a Host no older than `agent_host::COMPATIBLE_GENERATION`; the Panes of an older
//! Host stay disconnected until it is replaced. The Terminal Host keeps shells alive, so it only
//! changes when the user explicitly restarts every Host.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use stoa_domain::DaemonId;
use stoa_protocol::{DaemonHostKind, DaemonHostUpdate, DaemonHostVersion, DaemonHostWait};

#[cfg(not(target_os = "macos"))]
use crate::update::copy_executable;
use crate::{
    agent::AgentManager,
    agent_host,
    config::Paths,
    error::{DaemonError, DaemonResult},
    service, terminal_host,
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const CHECK_INTERVAL: Duration = Duration::from_secs(30);
const WAKEUP_DEBOUNCE: Duration = Duration::from_millis(200);
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(30 * 60);
const READY_TIMEOUT: Duration = Duration::from_secs(30);

/// Whether this Daemon refreshes Agent Host slots by itself. Development Daemons own child Hosts
/// rather than services.
pub fn automatic_agent_host_upgrade(development: bool, agent_service: bool) -> bool {
    !development && agent_service
}

/// The Hosts as they run now: the Agent Host new sessions start in, and the Terminal Host.
/// `waiting` is what keeps an older Agent Host running.
pub async fn observe(
    paths: &Paths,
    agent_endpoint: &Path,
    daemon_id: DaemonId,
    automatic_agent_host: bool,
    waiting: Option<DaemonHostWait>,
) -> Vec<DaemonHostVersion> {
    let state_dir = &paths.state_dir;
    let (agent, terminal) = tokio::join!(
        tokio::time::timeout(PROBE_TIMEOUT, agent_host::status(agent_endpoint, daemon_id)),
        tokio::time::timeout(PROBE_TIMEOUT, terminal_host::status(state_dir, daemon_id)),
    );
    let mut agent = report(
        DaemonHostKind::Agent,
        agent
            .ok()
            .and_then(Result::ok)
            .map(|status| (Some(status.version), status.generation)),
        agent_host::GENERATION,
        automatic_agent_host,
    );
    agent.compatible_generation = Some(agent_host::COMPATIBLE_GENERATION);
    // The update is complete once the older Agent Host has ended.
    if automatic_agent_host && waiting.is_some() && agent.update == DaemonHostUpdate::Current {
        agent.update = DaemonHostUpdate::Automatic;
    }
    if automatic_agent_host {
        if agent
            .generation
            .is_some_and(|generation| generation < agent_host::COMPATIBLE_GENERATION)
        {
            agent.update = DaemonHostUpdate::Deferred;
        }
        agent.waiting = waiting;
    }
    let mut terminal = report(
        DaemonHostKind::Terminal,
        terminal
            .ok()
            .and_then(Result::ok)
            .map(|status| (Some(status.version), status.generation)),
        terminal_host::GENERATION,
        false,
    );
    terminal.compatible_generation = Some(terminal_host::COMPATIBLE_GENERATION);
    vec![agent, terminal]
}

fn report(
    kind: DaemonHostKind,
    observed: Option<(Option<String>, u16)>,
    target: u16,
    automatic: bool,
) -> DaemonHostVersion {
    let Some((version, generation)) = observed else {
        return DaemonHostVersion {
            kind,
            version: None,
            generation: None,
            target_generation: target,
            compatible_generation: None,
            update: DaemonHostUpdate::Unknown,
            waiting: None,
        };
    };
    DaemonHostVersion {
        kind,
        version,
        generation: Some(generation),
        target_generation: target,
        compatible_generation: None,
        update: if generation >= target {
            DaemonHostUpdate::Current
        } else if automatic {
            DaemonHostUpdate::Automatic
        } else {
            DaemonHostUpdate::Deferred
        },
        waiting: None,
    }
}

/// The generation each Agent Host slot runs, `None` where none answers.
async fn slot_generations(endpoints: &[PathBuf], daemon_id: DaemonId) -> Vec<Option<u16>> {
    let mut generations = Vec::with_capacity(endpoints.len());
    for endpoint in endpoints {
        generations.push(
            tokio::time::timeout(PROBE_TIMEOUT, agent_host::status(endpoint, daemon_id))
                .await
                .ok()
                .and_then(Result::ok)
                .map(|status| status.generation),
        );
    }
    generations
}

/// The slot new sessions start in: the current one while it runs this Daemon's generation, else
/// one that does, else the newest Host this Daemon can use.
fn choose_slot(generations: &[Option<u16>], current: usize, target: u16) -> Option<usize> {
    let at_target = |slot: usize| {
        generations
            .get(slot)
            .copied()
            .flatten()
            .is_some_and(|generation| generation >= target)
    };
    if at_target(current) {
        return Some(current);
    }
    if let Some(slot) = (0..generations.len()).find(|slot| at_target(*slot)) {
        return Some(slot);
    }
    generations
        .iter()
        .enumerate()
        .filter_map(|(slot, generation)| generation.map(|generation| (slot, generation)))
        .filter(|(_, generation)| *generation >= agent_host::COMPATIBLE_GENERATION)
        .max_by_key(|(slot, generation)| (*generation, *slot == current))
        .map(|(slot, _)| slot)
}

/// Picks the Agent Host new sessions start in, before the Daemon recovers its Panes.
pub async fn choose_current_agent_host(agents: &AgentManager, daemon_id: DaemonId) {
    let slots = agents.host_slots();
    let generations = slot_generations(slots.endpoints(), daemon_id).await;
    if let Some(slot) = choose_slot(&generations, slots.current_slot(), agent_host::GENERATION) {
        slots.set_current(slot);
        if let Some(generation) = generations[slot] {
            slots.set_current_generation(generation);
        }
    }
}

/// Puts this Daemon's binary into an Agent Host slot and starts it there.
pub(crate) type RefreshSlot = Arc<
    dyn Fn(usize) -> std::pin::Pin<Box<dyn std::future::Future<Output = DaemonResult<()>> + Send>>
        + Send
        + Sync,
>;

/// The slots that stay registered when empty: an empty one takes the next generation. Others run
/// only while an older Host keeps Panes in both of these, and are removed once empty.
pub(crate) const KEPT_SLOTS: usize = 2;

/// How a Daemon starts this binary's Agent Host in a slot and removes a slot it no longer needs.
#[derive(Clone)]
pub(crate) struct SlotControl {
    pub(crate) refresh: RefreshSlot,
    pub(crate) retire: RefreshSlot,
}

/// The slots' Agent Host services.
pub(crate) fn service_slots(paths: Paths, daemon_id: DaemonId) -> SlotControl {
    let refresh_paths = paths.clone();
    SlotControl {
        refresh: Arc::new(move |slot| {
            let paths = refresh_paths.clone();
            Box::pin(async move { refresh_slot(&paths, daemon_id, slot).await })
        }),
        retire: Arc::new(move |slot| {
            let paths = paths.clone();
            Box::pin(async move { retire_slot(&paths, slot) })
        }),
    }
}

/// Keeps new sessions in an Agent Host of this Daemon's generation and moves the older Hosts'
/// Panes to it.
pub(crate) fn spawn_agent_host_handover(
    daemon_id: DaemonId,
    agents: Arc<AgentManager>,
    control: SlotControl,
    delay: Duration,
) -> tokio::task::JoinHandle<()> {
    let wakeup = agents.handover_notify();
    let mut handover = Handover::new(daemon_id, agents, control);
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let mut interval = tokio::time::interval(CHECK_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                () = wakeup.notified() => {
                    tokio::time::sleep(WAKEUP_DEBOUNCE).await;
                }
            }
            handover.step().await;
        }
    })
}

pub(crate) struct Handover {
    daemon_id: DaemonId,
    agents: Arc<AgentManager>,
    control: SlotControl,
    target: u16,
    /// When refreshing each slot last failed; it is tried again after `RETRY_AFTER_FAILURE`.
    failed: Vec<Option<Instant>>,
    /// The Panes incompatible Agent Hosts held at the last step.
    incompatible: usize,
}

impl Handover {
    pub(crate) fn new(
        daemon_id: DaemonId,
        agents: Arc<AgentManager>,
        control: SlotControl,
    ) -> Self {
        Self::for_generation(daemon_id, agents, control, agent_host::GENERATION)
    }

    pub(crate) fn for_generation(
        daemon_id: DaemonId,
        agents: Arc<AgentManager>,
        control: SlotControl,
        target: u16,
    ) -> Self {
        agents.host_slots().set_target_generation(target);
        let failed = vec![None; agents.host_slots().endpoints().len()];
        Self {
            daemon_id,
            agents,
            control,
            target,
            failed,
            incompatible: 0,
        }
    }

    pub(crate) async fn step(&mut self) {
        let endpoints = self.agents.host_slots().endpoints().to_vec();
        let mut generations = slot_generations(&endpoints, self.daemon_id).await;
        let mut current = self.agents.host_slots().current_slot();
        let target = self.target;
        let at_target =
            |generation: Option<u16>| generation.is_some_and(|generation| generation >= target);
        // Without a Host of this generation, a slot that runs no Pane becomes it: a kept slot
        // first, else one more slot, up to `AGENT_HOST_SLOTS`.
        let mut at_limit = false;
        if !generations.iter().any(|generation| at_target(*generation)) {
            let mut refreshed = false;
            let mut occupied = 0;
            for slot in 0..endpoints.len() {
                if !self.empty(slot, &endpoints[slot], generations[slot]).await {
                    occupied += 1;
                    continue;
                }
                if !self.retrying(slot) && self.refresh(slot).await {
                    generations[slot] = Some(self.target);
                    refreshed = true;
                    break;
                }
            }
            at_limit = !refreshed && occupied == endpoints.len();
        }
        if let Some(slot) = choose_slot(&generations, current, self.target) {
            let previous_generation = self.agents.host_slots().current_generation();
            if let Some(generation) = generations[slot] {
                self.agents.host_slots().set_current_generation(generation);
            }
            if slot != current {
                tracing::info!(
                    slot,
                    generation = generations[slot],
                    "New Agent sessions start in another Agent Host"
                );
                self.agents.host_slots().set_current(slot);
                self.agents.report_host_change();
                current = slot;
            }
            if generations[slot].is_some_and(|generation| generation != previous_generation) {
                self.agents.sync_pane_host_updates().await;
            }
        }
        let target_active = at_target(generations[current]);
        let mut waiting = 0;
        let mut incompatible = 0;
        for slot in (0..endpoints.len()).filter(|slot| *slot != current) {
            let Some(generation) = generations[slot] else {
                continue;
            };
            if target_active
                && !at_target(Some(generation))
                && generation >= agent_host::COMPATIBLE_GENERATION
            {
                self.agents.mark_slot_draining(&endpoints[slot]).await;
            }
            // Only an older Host's Panes move; a Host of this generation keeps its own.
            let remaining = if at_target(Some(generation)) {
                usize::from(!self.empty(slot, &endpoints[slot], Some(generation)).await)
            } else {
                self.agents
                    .move_quiet_panes(&endpoints[slot], generation)
                    .await
            };
            // A Host that did not answer the move's question reports no Panes left; its slot is
            // replaced only once it says itself that it runs none.
            if remaining == 0
                && !self.retrying(slot)
                && self.empty(slot, &endpoints[slot], Some(generation)).await
            {
                // An emptied kept slot runs this generation, ready for the next one; another
                // slot's Host ends with its last Pane.
                if slot < KEPT_SLOTS {
                    if !at_target(Some(generation)) {
                        self.refresh(slot).await;
                    }
                } else {
                    self.retire(slot).await;
                }
            }
            if !at_target(Some(generation)) {
                if generation < agent_host::COMPATIBLE_GENERATION {
                    incompatible += remaining;
                } else {
                    waiting += remaining;
                }
            }
        }
        self.agents
            .report_host_handover(waiting, incompatible, at_limit);
        // A Pane an incompatible Host let go of, other than by closing, resumes in this one.
        if incompatible < self.incompatible {
            self.agents.recover_released_panes().await;
        }
        self.incompatible = incompatible;
    }

    /// Whether refreshing the slot failed a moment ago; it is tried again after
    /// `RETRY_AFTER_FAILURE`.
    fn retrying(&self, slot: usize) -> bool {
        self.failed[slot].is_some_and(|failed| failed.elapsed() < RETRY_AFTER_FAILURE)
    }

    /// Whether no Host runs in the slot, or one that runs no Pane. A Host that is there but did
    /// not answer may hold Panes, so only a slot nothing listens in counts as having no Host.
    async fn empty(&self, _slot: usize, endpoint: &Path, generation: Option<u16>) -> bool {
        if generation.is_none() {
            return !agent_host::listening(endpoint, self.daemon_id).await;
        }
        matches!(
            tokio::time::timeout(PROBE_TIMEOUT, agent_host::inventory(endpoint, self.daemon_id)).await,
            Ok(Ok(panes)) if panes.is_empty()
        )
    }

    async fn retire(&mut self, slot: usize) {
        tracing::info!(slot, "Removing an empty Agent Host slot");
        if let Err(error) = (self.control.retire)(slot).await {
            tracing::warn!(slot, %error, "Agent Host slot removal failed");
            self.failed[slot] = Some(Instant::now());
        }
    }

    async fn refresh(&mut self, slot: usize) -> bool {
        tracing::info!(
            slot,
            to = self.target,
            "Starting this Daemon's Agent Host in an empty slot"
        );
        match (self.control.refresh)(slot).await {
            Ok(()) => {
                self.failed[slot] = None;
                true
            }
            Err(error) => {
                tracing::warn!(slot, %error, "Agent Host slot refresh failed");
                crate::telemetry::error(crate::telemetry::ErrorKind::SessionRecovery, None)
                    .attr("source", "agentHostUpgrade")
                    .emit();
                self.failed[slot] = Some(Instant::now());
                false
            }
        }
    }
}

/// Installs this binary as the slot's Agent Host and (re)starts its service. A Host that does not
/// come up gives way to the binary it replaced.
#[cfg(not(target_os = "macos"))]
async fn refresh_slot(paths: &Paths, daemon_id: DaemonId, slot: usize) -> DaemonResult<()> {
    service::validate_host_supervision()?;
    let (binary, endpoint) = (
        paths.agent_slot_binary(slot),
        paths.agent_slot_endpoint(slot),
    );
    if let Some(directory) = binary.parent() {
        std::fs::create_dir_all(directory)?;
    }
    let start = || {
        if slot == 0 {
            service::restart_agent_host()
        } else {
            service::install_agent_host_slot(paths, slot)
        }
    };
    let previous = binary.with_extension("previous");
    let restorable = binary.is_file() && copy_executable(&binary, &previous).is_ok();
    install_agent_host(&paths.binary, paths, slot)?;
    start()?;
    if let Err(error) = wait_for_agent_host(&endpoint, daemon_id).await {
        if restorable {
            copy_executable(&previous, &binary)?;
            start()?;
        }
        return Err(error);
    }
    let _ = std::fs::remove_file(previous);
    Ok(())
}

/// Installs this binary as the slot's Agent Host bundle (`host_bundle`) and (re)starts its service
/// there. A Host that does not come up gives way to the bundle the slot ran before.
#[cfg(target_os = "macos")]
async fn refresh_slot(paths: &Paths, daemon_id: DaemonId, slot: usize) -> DaemonResult<()> {
    use crate::host_bundle;

    service::validate_host_supervision()?;
    let endpoint = paths.agent_slot_endpoint(slot);
    let start = || {
        if slot == 0 {
            service::restart_agent_host()
        } else {
            service::install_agent_host_slot(paths, slot)
        }
    };
    let restorable = host_bundle::set_aside(paths, slot)?;
    let started = install_agent_host(&paths.binary, paths, slot).and_then(|()| start());
    let ready = match started {
        Ok(()) => wait_for_agent_host(&endpoint, daemon_id).await,
        Err(error) => Err(error),
    };
    if let Err(error) = ready {
        if restorable {
            host_bundle::restore(paths, slot)?;
            start()?;
        }
        return Err(error);
    }
    host_bundle::remove_previous(paths, slot);
    Ok(())
}

/// Puts `source` where Agent Host slot `slot` runs it: on macOS as the slot's signed app bundle
/// (`host_bundle`), elsewhere as a copy.
fn install_agent_host(source: &Path, paths: &Paths, slot: usize) -> DaemonResult<()> {
    #[cfg(target_os = "macos")]
    return crate::host_bundle::install_signed(
        crate::config::HostBundle::Agent,
        source,
        &paths.agent_slot_bundle(slot),
    );
    #[cfg(not(target_os = "macos"))]
    copy_executable(source, &paths.agent_slot_binary(slot))
}

/// Gives the first Agent Host slot a program of `source` when it has none, so its service can
/// start. A program it already has stays: replacing it is the handover's job.
pub(crate) fn install_agent_host_if_missing(paths: &Paths, source: &Path) -> DaemonResult<()> {
    if paths.agent_slot_binary(0).is_file() {
        return Ok(());
    }
    install_agent_host(source, paths, 0)
}

/// Stops slot `slot`'s Agent Host, removes its registration and its directory with the binary.
fn retire_slot(paths: &Paths, slot: usize) -> DaemonResult<()> {
    if slot < KEPT_SLOTS {
        return Ok(());
    }
    service::remove_agent_host_slot(slot)?;
    match std::fs::remove_dir_all(paths.agent_slot_endpoint(slot)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

pub(crate) async fn wait_for_agent_host(endpoint: &Path, daemon_id: DaemonId) -> DaemonResult<()> {
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if let Ok(Ok(status)) =
            tokio::time::timeout(PROBE_TIMEOUT, agent_host::status(endpoint, daemon_id)).await
            && status.generation >= agent_host::GENERATION
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(DaemonError::installation(
                "the new Agent Host did not report its generation; the previous one was restored",
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Replaces the Agent Host slots without restarting the Terminal Host.
pub(crate) async fn replace_agent_hosts(paths: &Paths, daemon_id: DaemonId) -> DaemonResult<()> {
    for slot in std::iter::once(0).chain(
        (1..crate::config::AGENT_HOST_SLOTS)
            .filter(|slot| service::agent_host_slot_registered(*slot)),
    ) {
        refresh_slot(paths, daemon_id, slot).await?;
    }
    Ok(())
}

/// Replaces only the Terminal Host binary/bundle with this Daemon's binary, leaving Agent Host
/// slots untouched.
pub fn refresh_terminal_host_binary(paths: &Paths) -> DaemonResult<()> {
    #[cfg(target_os = "macos")]
    return crate::host_bundle::install_signed(
        crate::config::HostBundle::Terminal,
        &paths.binary,
        &paths.terminal_bundle(),
    );
    #[cfg(not(target_os = "macos"))]
    copy_executable(&paths.binary, &paths.terminal_binary)
}

/// Before an explicit restart of every Host, bring their binaries up to this Daemon so the
/// restart is also the only time the Terminal Host changes. Windows tasks run copies of these
/// binaries, which the restart refreshes once each task has stopped. On macOS the Terminal Host's
/// bundle is replaced; the restart starts it from there.
pub fn refresh_host_binaries(paths: &Paths) -> DaemonResult<()> {
    install_agent_host(&paths.binary, paths, 0)?;
    for slot in (1..crate::config::AGENT_HOST_SLOTS)
        .filter(|slot| service::agent_host_slot_registered(*slot))
    {
        install_agent_host(&paths.binary, paths, slot)?;
    }
    refresh_terminal_host_binary(paths)
}

/// After every Host restarted, removes a bundle an interrupted refresh set aside in a macOS Agent
/// Host slot.
pub fn remove_replaced_agent_hosts(paths: &Paths) {
    #[cfg(target_os = "macos")]
    for slot in std::iter::once(0).chain(
        (1..crate::config::AGENT_HOST_SLOTS)
            .filter(|slot| service::agent_host_slot_registered(*slot)),
    ) {
        crate::host_bundle::remove_previous(paths, slot);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = paths;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_reports_compare_generations_not_versions() {
        let current = report(
            DaemonHostKind::Agent,
            Some((Some("0.2.98".into()), 12)),
            12,
            true,
        );
        assert_eq!(current.update, DaemonHostUpdate::Current);
        // An older Host is replaced once its Panes are idle, unless no service runs it.
        let older = report(
            DaemonHostKind::Agent,
            Some((Some("0.2.97".into()), 11)),
            12,
            true,
        );
        assert_eq!(older.update, DaemonHostUpdate::Automatic);
        assert_eq!(older.generation, Some(11));
        assert_eq!(older.target_generation, 12);
        assert_eq!(
            report(DaemonHostKind::Agent, Some((None, 11)), 12, false).update,
            DaemonHostUpdate::Deferred
        );
        let terminal = report(DaemonHostKind::Terminal, Some((None, 1)), 2, false);
        assert_eq!(terminal.update, DaemonHostUpdate::Deferred);
        let missing = report(DaemonHostKind::Terminal, None, 9, false);
        assert_eq!(missing.update, DaemonHostUpdate::Unknown);
        assert_eq!(missing.version, None);
    }

    #[test]
    fn new_sessions_start_in_a_host_of_this_generation_else_the_newest_usable_one() {
        let old = agent_host::COMPATIBLE_GENERATION;
        let target = old + 2;
        // The current slot keeps new sessions while it runs this generation.
        assert_eq!(
            choose_slot(&[Some(target), Some(target)], 1, target),
            Some(1)
        );
        assert_eq!(choose_slot(&[Some(old), Some(target)], 0, target), Some(1));
        // Without one, the newest Host the Daemon can use, the current one on a tie.
        assert_eq!(choose_slot(&[Some(old), Some(old + 1)], 0, target), Some(1));
        assert_eq!(choose_slot(&[Some(old), Some(old)], 1, target), Some(1));
        assert_eq!(choose_slot(&[Some(old), None], 1, target), Some(0));
        assert_eq!(choose_slot(&[Some(old - 1), None], 0, target), None);
        assert_eq!(choose_slot(&[None, None], 0, target), None);
    }

    #[test]
    fn only_service_managed_daemons_replace_the_agent_host() {
        assert!(!automatic_agent_host_upgrade(true, true));
        assert!(!automatic_agent_host_upgrade(false, false));
        assert!(automatic_agent_host_upgrade(false, true));
    }

    #[test]
    fn a_reported_host_serializes_for_the_server() {
        let value = serde_json::to_value(report(
            DaemonHostKind::Agent,
            Some((Some("0.2.122".into()), 11)),
            12,
            true,
        ))
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "kind":"agent","version":"0.2.122","generation":11,
                "targetGeneration":12,"update":"automatic"
            })
        );
        // A newer Daemon's value must not break an older reader.
        let future: DaemonHostVersion = serde_json::from_value(serde_json::json!({
            "kind":"browser","targetGeneration":1,"update":"staged"
        }))
        .unwrap();
        assert_eq!(future.kind, DaemonHostKind::Other);
        assert_eq!(future.update, DaemonHostUpdate::Unknown);
    }
}
