//! Lightweight, principle-clean Host job scheduler and trigger engine (`stoa job`).
//!
//! Jobs live as plain markdown files in `<config>/jobs/<slug>.md`, keep runtime state and
//! webhook secrets under `<state>/jobs/` and `stoa.db`, and execute by opening ordinary Root
//! Agent Panes, messaging conversation-linked Panes, or running shell commands — without injecting
//! prompts, skills, MCP servers or environment variables into Agent sessions.
pub mod definition;
pub mod gate;
pub mod rpc;
pub mod runner;
pub mod schedule;
pub mod store;
pub mod webhook;

use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::{
    AgentTurnState, HostInvalidJobFile, HostJobDetail, HostJobGateConfig, HostJobGateState,
    HostJobRun, HostJobSummary, HostJobsAction, HostJobsResponse, HostJobsSummary,
};
use tokio::sync::{Mutex, Notify, mpsc, watch};
use url::Url;
use uuid::Uuid;

use crate::{
    agent::{AgentManager, PaneEvent},
    error::{DaemonError, DaemonResult, Message},
    jobs::{
        definition::{
            CatchUpPolicy, FileEventKind, FileTrigger, GateConfig, GateWhen, InvalidJobFile,
            IsolationKind, JobChainEvent, JobChainTrigger, JobFrontMatter, JobTargetKind,
            LoadedJob, OnceTrigger, OverlapPolicy, PaneTrigger, PaneTriggerEvent, ScheduleTrigger,
            WebhookTrigger, load_jobs_dir, render_job_markdown, slug_for_name, validate_job,
        },
        gate::GateOutcome,
        rpc::{
            LocalInvalidJobFile, LocalJobCreateRequest, LocalJobCreateResponse,
            LocalJobDeleteRequest, LocalJobDeleteResponse, LocalJobHookRequest,
            LocalJobHookResponse, LocalJobListResponse, LocalJobPaneAnchor, LocalJobPathResponse,
            LocalJobRunRecord, LocalJobRunRequest, LocalJobRunResponse, LocalJobRunsRequest,
            LocalJobRunsResponse, LocalJobSetEnabledRequest, LocalJobShowRequest,
            LocalJobShowResponse, LocalJobSummary, LocalJobSummaryResponse, LocalJobUpdateRequest,
        },
        runner::{RunOutcome, TriggerPayload, execute_job_run, unix_now},
        schedule::format_local_rfc3339,
        store::ResumablePaneRun,
    },
};

const MAX_CONCURRENT_RUNS: usize = 10;
const MAX_CHAIN_DEPTH: u32 = 10;
const SCAN_INTERVAL: Duration = Duration::from_secs(5);
const MAX_TICK_SLEEP: Duration = Duration::from_secs(15);
const SELF_WRITE_GRACE: Duration = Duration::from_secs(10);

struct ActiveRun {
    job_id: Uuid,
    pane_id: Option<PaneId>,
    target_kind: JobTargetKind,
}

/// Keeps local shell jobs and shell gates paused while a Daemon upgrade is draining and swapping
/// binaries, automatically resuming scheduling if the upgrade does not replace this process.
pub struct UpgradeDrainGuard {
    service: Arc<JobService>,
}

impl Drop for UpgradeDrainGuard {
    fn drop(&mut self) {
        self.service
            .draining_for_upgrade
            .store(false, Ordering::Release);
        self.service.drain_notify.notify_waiters();
        self.service.wake.notify_one();
    }
}

struct GateRunGuard<'a> {
    service: &'a JobService,
}

impl<'a> GateRunGuard<'a> {
    async fn acquire(service: &'a JobService) -> Self {
        loop {
            let resumed = service.drain_notify.notified();
            {
                // The upgrade checks active work under the same lock.
                let _state = service.state.lock().await;
                if !service.draining_for_upgrade.load(Ordering::Acquire) {
                    return Self::enter(service);
                }
            }
            resumed.await;
        }
    }

    fn enter(service: &'a JobService) -> Self {
        service.active_shell_gates.fetch_add(1, Ordering::AcqRel);
        Self { service }
    }
}

impl Drop for GateRunGuard<'_> {
    fn drop(&mut self) {
        self.service
            .active_shell_gates
            .fetch_sub(1, Ordering::AcqRel);
        self.service.drain_notify.notify_waiters();
    }
}

/// At most one automatic schedule/file gate per job. A due deadline stays in
/// SQLite and a pending file batch stays in its bucket until a slot is available.
#[derive(Default)]
struct SchedulerGates {
    running: HashSet<Uuid>,
    tasks: tokio::task::JoinSet<Uuid>,
}

impl SchedulerGates {
    fn busy(&self, job: &LoadedJob) -> bool {
        self.running.contains(&job.id)
            || (job.front_matter.gate.is_some() && self.running.len() >= MAX_CONCURRENT_RUNS)
    }

    async fn submit(
        &mut self,
        service: &Arc<JobService>,
        job: LoadedJob,
        payload: TriggerPayload,
        scheduled: Option<store::TriggerStateRow>,
    ) {
        let gated = job.front_matter.gate.is_some();
        let id = job.id;
        let service = Arc::clone(service);
        let admission = async move {
            let retry_due = gated && scheduled.is_some();
            if let Err(error) = service.admit(job, payload, false, scheduled).await {
                tracing::error!(%error, job_id = %id, "automatic job admission failed");
                // Completion wakes the scheduler. A failed transaction left this deadline due.
                if retry_due {
                    tokio::time::sleep(SCAN_INTERVAL).await;
                }
            }
            id
        };
        if gated {
            assert!(self.running.insert(id));
            self.tasks.spawn(admission);
        } else {
            admission.await;
        }
    }
}

struct QueuedRun {
    job: LoadedJob,
    run_id: Uuid,
    run_number: i64,
    payload: TriggerPayload,
}

struct FileDebounceBucket {
    files: HashSet<String>,
    deadline: Instant,
}

struct RuntimeState {
    jobs: Vec<LoadedJob>,
    invalid: Vec<InvalidJobFile>,
    active: HashMap<Uuid, ActiveRun>,
    queue: VecDeque<QueuedRun>,
    deliveries: HashMap<Uuid, Arc<Mutex<()>>>,
    self_write_until: HashMap<Uuid, Instant>,
    file_debounce: HashMap<Uuid, FileDebounceBucket>,
    /// Tracks previous pane turn state for edge-triggered `paneTrigger` events.
    pane_states: HashMap<PaneId, AgentTurnState>,
    watches: Option<(RecommendedWatcher, HashSet<PathBuf>)>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            jobs: Vec::new(),
            invalid: Vec::new(),
            active: HashMap::new(),
            queue: VecDeque::new(),
            deliveries: HashMap::new(),
            self_write_until: HashMap::new(),
            file_debounce: HashMap::new(),
            pane_states: HashMap::new(),
            watches: None,
        }
    }

    fn sync_watches(
        &mut self,
        targets: HashSet<PathBuf>,
        events: &mpsc::Sender<notify::Event>,
    ) -> notify::Result<()> {
        if targets.is_empty() {
            self.watches = None;
            return Ok(());
        }
        if self.watches.is_none() {
            let events = events.clone();
            let watcher =
                notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
                    match result {
                        Ok(event) => {
                            if let Err(error) = events.try_send(event) {
                                tracing::warn!(%error, "could not deliver job file event");
                            }
                        }
                        Err(error) => tracing::warn!(%error, "job file watcher error"),
                    }
                })?;
            self.watches = Some((watcher, HashSet::new()));
        }
        let (watcher, paths) = self.watches.as_mut().unwrap();
        paths.retain(|path| {
            if targets.contains(path) {
                return true;
            }
            if let Err(error) = watcher.unwatch(path) {
                tracing::warn!(target: "stoa_local::process", %error, path = %path.display(), "failed to unwatch job file path");
            }
            false
        });
        register_watches(paths, targets, |path| {
            watcher.watch(path, RecursiveMode::Recursive)
        });
        Ok(())
    }

    fn find_job(&self, name_or_id: &str) -> Option<&LoadedJob> {
        let needle = name_or_id.trim();
        if let Ok(id) = Uuid::parse_str(needle)
            && let Some(job) = self.jobs.iter().find(|j| j.id == id)
        {
            return Some(job);
        }
        self.jobs
            .iter()
            .find(|j| j.name().eq_ignore_ascii_case(needle))
    }

    fn rejection(&self, job: &LoadedJob) -> Option<Message> {
        let Some(current) = self.jobs.iter().find(|j| j.id == job.id) else {
            return Some(stoa_protocol::agent_text!("daemon.jobs.run.definitionRemoved").into());
        };
        if job.front_matter.target == JobTargetKind::Pane
            && (current.front_matter.target != JobTargetKind::Pane
                || current.front_matter.pane != job.front_matter.pane)
        {
            return Some(stoa_protocol::agent_text!("daemon.jobs.run.targetPaneChanged").into());
        }
        None
    }

    fn active_count_for_job(&self, job_id: Uuid) -> usize {
        self.active.values().filter(|r| r.job_id == job_id).count()
    }

    fn active_or_queued_count_for_job(&self, job_id: Uuid) -> usize {
        self.active_count_for_job(job_id) + self.queue.iter().filter(|r| r.job.id == job_id).count()
    }
}

pub struct JobService {
    config_jobs_dir: PathBuf,
    state_jobs_dir: PathBuf,
    server_url: Url,
    daemon_id: DaemonId,
    pool: SqlitePool,
    agents: Arc<AgentManager>,
    state: Mutex<RuntimeState>,
    definitions: Mutex<()>,
    dispatch: Mutex<()>,
    wake: Arc<Notify>,
    drain_notify: Arc<Notify>,
    #[cfg(test)]
    event_notify: Arc<Notify>,
    draining_for_upgrade: AtomicBool,
    active_shell_gates: AtomicUsize,
    changes: watch::Sender<u64>,
    file_events: Option<mpsc::Sender<notify::Event>>,
}

impl JobService {
    pub fn start(
        config_dir: PathBuf,
        state_dir: PathBuf,
        server_url: Url,
        daemon_id: DaemonId,
        pool: SqlitePool,
        agents: Arc<AgentManager>,
    ) -> Arc<Self> {
        let config_jobs_dir = config_dir.join("jobs");
        let state_jobs_dir = state_dir.join("jobs");
        let (fs_tx, fs_rx) = mpsc::channel::<notify::Event>(256);
        let service = Arc::new(Self {
            config_jobs_dir,
            state_jobs_dir,
            server_url,
            daemon_id,
            pool,
            agents,
            state: Mutex::new(RuntimeState::new()),
            definitions: Mutex::new(()),
            dispatch: Mutex::new(()),
            wake: Arc::new(Notify::new()),
            drain_notify: Arc::new(Notify::new()),
            #[cfg(test)]
            event_notify: Arc::new(Notify::new()),
            draining_for_upgrade: AtomicBool::new(false),
            active_shell_gates: AtomicUsize::new(0),
            changes: watch::channel(0).0,
            file_events: Some(fs_tx),
        });

        service.agents.job_events();
        let scheduler = Arc::clone(&service);
        tokio::spawn(async move {
            scheduler.reload_from_disk().await;
            if let Err(error) = scheduler.recover_startup_runs().await {
                tracing::error!(%error, "failed to recover dispatched pane jobs");
            }
            tokio::spawn(Arc::clone(&scheduler).agent_event_loop());
            scheduler.scheduler_loop().await;
        });
        tokio::spawn(Arc::clone(&service).file_event_loop(fs_rx));
        service
    }

    /// Creates a `JobService` without spawning background loops (for deterministic unit tests).
    #[cfg(any(test, feature = "test-support"))]
    pub fn new_for_test(
        config_dir: PathBuf,
        state_dir: PathBuf,
        server_url: Url,
        daemon_id: DaemonId,
        pool: SqlitePool,
        agents: Arc<AgentManager>,
    ) -> Arc<Self> {
        Arc::new(Self {
            config_jobs_dir: config_dir.join("jobs"),
            state_jobs_dir: state_dir.join("jobs"),
            server_url,
            daemon_id,
            pool,
            agents,
            state: Mutex::new(RuntimeState::new()),
            definitions: Mutex::new(()),
            dispatch: Mutex::new(()),
            wake: Arc::new(Notify::new()),
            drain_notify: Arc::new(Notify::new()),
            #[cfg(test)]
            event_notify: Arc::new(Notify::new()),
            draining_for_upgrade: AtomicBool::new(false),
            active_shell_gates: AtomicUsize::new(0),
            changes: watch::channel(0).0,
            file_events: None,
        })
    }

    /// Pauses admitting new local shell jobs and waits up to `timeout` for in-flight shell command
    /// runs and shell gates to finish before a Daemon upgrade replaces this process. Pane-targeted
    /// runs do not block upgrades because the replacement Daemon reattaches to their Agent Panes.
    pub async fn begin_upgrade_drain(
        self: &Arc<Self>,
        timeout: Duration,
    ) -> Result<UpgradeDrainGuard, stoa_protocol::LocalizedText> {
        self.draining_for_upgrade.store(true, Ordering::Release);
        let guard = UpgradeDrainGuard {
            service: Arc::clone(self),
        };
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.drain_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let active = self.active_local_work_count().await;
            if active == 0 {
                return Ok(guard);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(stoa_protocol::localized!(
                    "daemon.jobs.upgradeWaitsForShellWork",
                    count = active
                ));
            }
            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep_until(deadline) => {}
            }
        }
    }

    async fn active_local_work_count(&self) -> usize {
        let shell_runs = self
            .state
            .lock()
            .await
            .active
            .values()
            .filter(|run| run.target_kind == JobTargetKind::Command)
            .count();
        shell_runs + self.active_shell_gates.load(Ordering::Acquire)
    }

    /// Fails non-resumable runs from a previous Daemon process and reattaches already-dispatched
    /// Pane-targeted runs to their surviving Agent Panes.
    async fn recover_startup_runs(self: &Arc<Self>) -> DaemonResult<usize> {
        if let Err(error) = store::fail_interrupted_runs_on_startup(&self.pool, unix_now()).await {
            tracing::error!(%error, "failed to close interrupted job runs");
        }
        let resumable = store::load_resumable_pane_runs_on_startup(&self.pool).await?;
        if resumable.is_empty() {
            return Ok(0);
        }
        {
            let mut state = self.state.lock().await;
            for run in &resumable {
                state.active.insert(
                    run.run_id,
                    ActiveRun {
                        job_id: run.job_id,
                        pane_id: Some(run.pane_id),
                        target_kind: JobTargetKind::Pane,
                    },
                );
            }
        }
        self.notify_changed();
        let count = resumable.len();
        for run in resumable {
            let service = Arc::clone(self);
            tokio::spawn(async move {
                service.resume_pane_run(run).await;
            });
        }
        Ok(count)
    }

    async fn resume_pane_run(self: Arc<Self>, run: ResumablePaneRun) {
        self.agents
            .wait_for_initial_reconcile(Some(Duration::from_secs(30)), None)
            .await;
        self.agents
            .wait_until_pane_settled(run.pane_id, Duration::from_secs(15), None)
            .await;
        let (state, error) = runner::wait_for_pane_turn_completion(
            &self.agents,
            run.pane_id,
            run.before_completed_turns,
        )
        .await;
        let outcome = RunOutcome {
            state,
            pane_id: Some(run.pane_id),
            workspace_id: run.workspace_id,
            tab_id: run.tab_id,
            worktree_path: run.worktree_path,
            exit_code: None,
            summary: None,
            error,
        };
        self.finish_active_run(run.job_id, &run.job_name, run.run_id, run.depth, outcome)
            .await;
    }

    pub fn subscribe_changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn notify_changed(&self) {
        self.changes.send_modify(|rev| *rev = rev.wrapping_add(1));
    }

    pub fn config_jobs_dir(&self) -> &Path {
        &self.config_jobs_dir
    }

    pub fn state_jobs_dir(&self) -> &Path {
        &self.state_jobs_dir
    }

    /// Serialize target edits and prompt delivery for this job only. Never wait
    /// for an idle Pane or a completed turn with this lock held.
    async fn lock_delivery(&self, id: Uuid) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut state = self.state.lock().await;
            state
                .deliveries
                .retain(|_, lock| Arc::strong_count(lock) > 1);
            Arc::clone(state.deliveries.entry(id).or_default())
        };
        lock.lock_owned().await
    }

    async fn bind_run(&self, run_id: Uuid, pane: PaneId) {
        if let Some(active) = self.state.lock().await.active.get_mut(&run_id) {
            active.pane_id = Some(pane);
        }
    }

    pub async fn reload_from_disk(&self) {
        if let Err(error) = self.try_reload_from_disk().await {
            tracing::error!(%error, "could not reload job definitions");
        }
    }

    async fn try_reload_from_disk(&self) -> DaemonResult<()> {
        // Publish scans in order, including the schedule and anchor updates before publication.
        let definitions = self.definitions.lock().await;
        self.publish_definitions(&definitions, None).await
    }

    // Hold definitions before taking any delivery locks. An edit or deletion
    // already owns the delivery lock for its own job.
    async fn publish_definitions(
        &self,
        _definitions: &tokio::sync::MutexGuard<'_, ()>,
        editing: Option<Uuid>,
    ) -> DaemonResult<()> {
        let dir = self.config_jobs_dir.clone();
        let (jobs, invalid) = stoa_text::spawn_blocking(move || load_jobs_dir(&dir))
            .await
            .map_err(|error| DaemonError::configuration(format!("job definition scan: {error}")))?;
        let disabled = {
            let state = self.state.lock().await;
            (state.jobs != jobs).then(|| {
                state
                    .jobs
                    .iter()
                    .filter(|job| !job.enabled())
                    .map(|job| job.id)
                    .collect::<HashSet<_>>()
            })
        };
        let mut handoffs = Vec::new();
        if let Some(disabled) = disabled {
            // A manual edit can detach a Pane just as a CLI edit can. Wait only
            // for deliveries whose target is about to change or disappear.
            let targets: HashMap<_, _> = jobs
                .iter()
                .filter(|job| job.front_matter.target == JobTargetKind::Pane)
                .filter_map(|job| job.front_matter.pane.map(|pane| (job.id, pane)))
                .collect();
            let detached = self
                .state
                .lock()
                .await
                .jobs
                .iter()
                .filter(|job| {
                    job.front_matter.target == JobTargetKind::Pane
                        && Some(job.id) != editing
                        && targets.get(&job.id).copied() != job.front_matter.pane
                })
                .map(|job| job.id)
                .collect::<Vec<_>>();
            for id in detached {
                handoffs.push(self.lock_delivery(id).await);
            }
            // Advance missed deadlines before a re-enabled job becomes visible to the scheduler.
            for job in jobs
                .iter()
                .filter(|job| job.enabled() && disabled.contains(&job.id))
            {
                self.resume_schedule(job, unix_now()).await?;
            }
        }
        let watch_targets: HashSet<PathBuf> = jobs
            .iter()
            .filter(|job| job.enabled())
            .filter_map(|job| job.front_matter.file.as_ref())
            .map(|file| PathBuf::from(&file.path))
            .filter(|path| path.exists())
            .collect();

        let changed = {
            let mut state = self.state.lock().await;
            let changed = state.jobs != jobs || state.invalid != invalid;
            state.jobs = jobs;
            state.invalid = invalid;
            if let Some(events) = &self.file_events
                && let Err(error) = state.sync_watches(watch_targets, events)
            {
                tracing::warn!(%error, "failed to start job file watcher");
            }
            changed
        };
        if changed {
            self.notify_changed();
        }
        Ok(())
    }

    async fn resume_schedule(&self, job: &LoadedJob, now: i64) -> DaemonResult<()> {
        if job.schedule_signature().is_none() {
            return Ok(());
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let previous = store::load_trigger_state(&mut *tx, job.id).await?;
        if let Some(mut eval) = schedule::evaluate_time_trigger(job, previous.as_ref(), now)?
            && eval.should_fire
        {
            // A one-shot uses last_fired_at to remember a missed occurrence. A recurring
            // schedule needs only its next deadline and keeps the last actual trigger time.
            if job.front_matter.schedule.is_some() {
                eval.next_state.last_fired_at = previous.and_then(|row| row.last_fired_at);
            }
            store::save_trigger_state(&mut *tx, &eval.next_state).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    // CLI refreshes may initialize a future deadline but only admission consumes a due one.
    async fn refresh_schedule(
        &self,
        job: &LoadedJob,
        now: i64,
    ) -> DaemonResult<Option<schedule::DueEvaluation>> {
        if job.schedule_signature().is_none() {
            return Ok(None);
        }
        let previous = store::load_trigger_state(&self.pool, job.id).await?;
        let evaluation = schedule::evaluate_time_trigger(job, previous.as_ref(), now)?;
        if let Some(eval) = &evaluation
            && !eval.should_fire
            && previous.as_ref() != Some(&eval.next_state)
        {
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            if store::load_trigger_state(&mut *tx, job.id).await? == previous {
                store::save_trigger_state(&mut *tx, &eval.next_state).await?;
            }
            tx.commit().await?;
        }
        Ok(evaluation)
    }

    async fn scheduler_loop(self: Arc<Self>) {
        let mut last_scan = Instant::now();
        let mut gates = SchedulerGates::default();

        loop {
            if last_scan.elapsed() >= SCAN_INTERVAL {
                self.reload_from_disk().await;
                last_scan = Instant::now();
            }

            if self.draining_for_upgrade.load(Ordering::Acquire) {
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_secs(1)) => {}
                    () = self.wake.notified() => {}
                }
                continue;
            }

            // 1. Evaluate due schedule/once triggers and expirations.
            let jobs_snapshot = { self.state.lock().await.jobs.clone() };
            let mut next_wake = MAX_TICK_SLEEP;

            for job in jobs_snapshot {
                let now_unix = unix_now();
                if !job.enabled() {
                    continue;
                }
                if let Some(expires_at) = &job.front_matter.expires_at
                    && let Ok(exp) = schedule::parse_timestamp(expires_at)
                    && now_unix >= exp
                {
                    if let Err(error) = self.disable_job_on_disk(&job).await {
                        tracing::warn!(%error, job_id = %job.id, "could not disable expired job");
                    }
                    continue;
                }

                if gates.busy(&job) {
                    continue;
                }
                match self.refresh_schedule(&job, now_unix).await {
                    Ok(Some(eval)) => {
                        if let Some(next_at) = eval.next_state.next_fire_at {
                            let wait_secs = u64::try_from((next_at - now_unix).max(1)).unwrap_or(1);
                            next_wake = next_wake.min(Duration::from_secs(wait_secs));
                        }
                        if eval.should_fire {
                            let payload = TriggerPayload {
                                kind: eval.trigger_kind.into(),
                                detail: None,
                                ..Default::default()
                            };
                            gates
                                .submit(&self, job, payload, Some(eval.next_state))
                                .await;
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!(%error, job = %job.name(), "schedule evaluation failed");
                    }
                }
            }

            // 2. Drain expired file debounce buckets.
            let now_inst = Instant::now();
            let mut ready = Vec::new();
            {
                let mut state = self.state.lock().await;
                let RuntimeState {
                    jobs,
                    file_debounce,
                    ..
                } = &mut *state;
                let mut slots = MAX_CONCURRENT_RUNS - gates.running.len();
                file_debounce.retain(|id, bucket| {
                    let Some(job) = jobs.iter().find(|job| {
                        job.id == *id && job.enabled() && job.front_matter.file.is_some()
                    }) else {
                        return false;
                    };
                    if bucket.deadline > now_inst {
                        next_wake = next_wake.min(bucket.deadline - now_inst);
                        return true;
                    }
                    if gates.running.contains(id) {
                        return true;
                    }
                    if job.front_matter.gate.is_some() {
                        if slots == 0 {
                            return true;
                        }
                        slots -= 1;
                    }
                    ready.push((job.clone(), std::mem::take(&mut bucket.files)));
                    false
                });
            }
            for (job, paths) in ready {
                let mut files: Vec<_> = paths.into_iter().collect();
                files.sort();
                let detail = Some(format!("{} file(s) changed", files.len()));
                let payload = TriggerPayload {
                    kind: "file".into(),
                    detail,
                    files,
                    ..Default::default()
                };
                gates.submit(&self, job, payload, None).await;
            }

            // 3. Dispatch queued runs if capacity allows.
            self.drain_queue().await;

            let sleep_for = next_wake.min(SCAN_INTERVAL);
            tokio::select! {
                Some(result) = gates.tasks.join_next(), if !gates.tasks.is_empty() => {
                    gates.running.remove(&result.expect("scheduler gate task failed"));
                }
                () = tokio::time::sleep(sleep_for) => {}
                () = self.wake.notified() => {}
            }
        }
    }

    async fn file_event_loop(self: Arc<Self>, mut rx: mpsc::Receiver<notify::Event>) {
        while let Some(event) = rx.recv().await {
            let Some(kind) = map_notify_kind(&event.kind) else {
                continue;
            };
            if event.paths.is_empty() {
                continue;
            }
            let now = Instant::now();
            let mut woke = false;
            {
                let mut state = self.state.lock().await;
                let matches: Vec<(Uuid, Duration, Vec<String>)> = state
                    .jobs
                    .iter()
                    .filter(|job| job.enabled())
                    .filter_map(|job| {
                        let ft = job.front_matter.file.as_ref()?;
                        if !ft.events.contains(&kind) {
                            return None;
                        }
                        // The watcher cannot identify the writer. Suppress the whole window.
                        if state.active_count_for_job(job.id) > 0
                            || state
                                .self_write_until
                                .get(&job.id)
                                .is_some_and(|until| now < *until)
                        {
                            return None;
                        }
                        let matched_files: Vec<String> = event
                            .paths
                            .iter()
                            .filter(|path| file_trigger_matches(ft, path))
                            .map(|path| path.to_string_lossy().into_owned())
                            .collect();
                        if matched_files.is_empty() {
                            return None;
                        }
                        let debounce = ft.debounce_duration().unwrap_or(Duration::from_secs(5));
                        Some((job.id, debounce, matched_files))
                    })
                    .collect();

                for (job_id, debounce, files) in matches {
                    let deadline = now + debounce;
                    let bucket =
                        state
                            .file_debounce
                            .entry(job_id)
                            .or_insert_with(|| FileDebounceBucket {
                                files: HashSet::new(),
                                deadline,
                            });
                    bucket.files.extend(files);
                    bucket.deadline = deadline;
                    woke = true;
                }
            }
            if woke {
                self.wake.notify_one();
            }
        }
    }

    async fn agent_event_loop(self: Arc<Self>) {
        let events = self.agents.job_events();
        loop {
            let batch = events.next().await;
            if let Err(error) = self.refresh_anchors(&batch.anchors).await {
                tracing::error!(%error, "failed to resolve resumed job panes");
            }
            for (pane, event) in batch.transitions {
                self.handle_agent_event(pane, event).await;
            }
        }
    }

    async fn refresh_anchors(&self, changed: &HashSet<PaneId>) -> DaemonResult<()> {
        let targets: Vec<_> = self
            .state
            .lock()
            .await
            .jobs
            .iter()
            .filter(|job| job.front_matter.target == JobTargetKind::Pane)
            .filter_map(|job| job.front_matter.pane.map(|pane| (job.id, pane)))
            .collect();
        if targets.is_empty() {
            return Ok(());
        }
        let resumed = store::resumed_panes(&self.pool).await?;
        for (job, target) in targets {
            let live = resumed.get(&(job, target)).copied().unwrap_or(target);
            if changed.contains(&live)
                && let Err(error) = self.refresh_anchor(job, target, live).await
            {
                tracing::error!(%error, job_id = %job, "failed to refresh job pane anchor");
            }
        }
        Ok(())
    }

    async fn refresh_anchor(&self, job: Uuid, target: PaneId, live: PaneId) -> DaemonResult<()> {
        let _delivery = self.lock_delivery(job).await;
        // A retarget or another resume may have won while this event was pending.
        if !self.state.lock().await.jobs.iter().any(|j| {
            j.id == job
                && j.front_matter.target == JobTargetKind::Pane
                && j.front_matter.pane == Some(target)
        }) {
            return Ok(());
        }
        let saved = store::load_pane_anchor(&self.pool, job, Some(target)).await?;
        if saved.as_ref().map_or(target, |a| a.pane_id) != live {
            return Ok(());
        }
        let Some(info) = self.agents.job_pane_info(live).await else {
            return Ok(());
        };
        if info.provider_session_id.is_none() {
            return Ok(());
        }
        let anchor = LocalJobPaneAnchor {
            pane_id: live,
            workspace_id: saved.as_ref().and_then(|a| a.workspace_id),
            provider: Some(info.provider),
            provider_session_id: info.provider_session_id,
            cwd: info
                .cwd
                .or_else(|| saved.as_ref().and_then(|a| a.cwd.clone())),
        };
        if saved.as_ref() != Some(&anchor) {
            store::save_pane_anchor(&self.pool, job, target, &anchor, unix_now()).await?;
        }
        Ok(())
    }

    async fn handle_agent_event(self: &Arc<Self>, pane_id: PaneId, event: PaneEvent) {
        let triggered_event: Option<PaneTriggerEvent> = match event {
            PaneEvent::Snapshot(state) => {
                // Hydrate baseline liveness on recovery without firing a synthetic edge event and
                // without marking a terminal outcome before a recovered TurnState arrives.
                let baseline = if state == AgentTurnState::Running {
                    AgentTurnState::Running
                } else {
                    AgentTurnState::Idle
                };
                let mut guard = self.state.lock().await;
                guard.pane_states.insert(pane_id, baseline);
                None
            }
            PaneEvent::Turn(state) => {
                let prev = {
                    let mut guard = self.state.lock().await;
                    guard.pane_states.insert(pane_id, state)
                };
                match (prev, state) {
                    (_, AgentTurnState::Completed) if prev != Some(AgentTurnState::Completed) => {
                        Some(PaneTriggerEvent::Finished)
                    }
                    (Some(AgentTurnState::Running), AgentTurnState::Idle) => {
                        Some(PaneTriggerEvent::Finished)
                    }
                    (_, AgentTurnState::Failed) if prev != Some(AgentTurnState::Failed) => {
                        Some(PaneTriggerEvent::Failed)
                    }
                    _ => None,
                }
            }
            PaneEvent::Approval => Some(PaneTriggerEvent::Approval),
        };

        if let Some(pane_event) = triggered_event {
            let matching_jobs: Vec<LoadedJob> = {
                self.state
                    .lock()
                    .await
                    .jobs
                    .iter()
                    .filter(|job| {
                        job.enabled()
                            && job
                                .front_matter
                                .pane_trigger
                                .as_ref()
                                .is_some_and(|pt| pt.pane == pane_id && pt.on == pane_event)
                    })
                    .cloned()
                    .collect()
            };
            let label = match pane_event {
                PaneTriggerEvent::Finished => "finished",
                PaneTriggerEvent::Failed => "failed",
                PaneTriggerEvent::Approval => "approval",
            };
            for job in matching_jobs {
                let payload = TriggerPayload {
                    kind: "pane".into(),
                    detail: Some(format!("{pane_id} ({label})")),
                    ..Default::default()
                };
                if let Err(error) = self.enqueue_trigger(job, payload, false).await {
                    tracing::error!(%error, %pane_id, "pane job admission failed");
                }
            }
        }
        #[cfg(test)]
        self.event_notify.notify_waiters();
    }

    /// Handles an incoming `JobHook` control message relayed by the Server.
    pub async fn handle_webhook(
        self: &Arc<Self>,
        hook_id: &str,
        method: &str,
        headers: BTreeMap<String, String>,
        body_base64: &str,
        url: &str,
    ) -> (u16, Value) {
        let hook = match store::load_hook_by_id(&self.pool, hook_id).await {
            Ok(Some(hook)) => hook,
            Ok(None) => return (404, json!({"error": "not_found"})),
            Err(error) => {
                tracing::warn!(%error, "job hook lookup failed");
                return (500, json!({"error": "internal_error"}));
            }
        };

        let job = {
            let state = self.state.lock().await;
            state.jobs.iter().find(|j| j.id == hook.job_id).cloned()
        };
        let Some(job) = job else {
            return (404, json!({"error": "not_found"}));
        };
        if !job.enabled() {
            return (404, json!({"error": "not_found"}));
        }
        let Some(webhook_cfg) = job.front_matter.webhook.as_ref() else {
            return (404, json!({"error": "not_found"}));
        };

        let Ok(raw_body) = BASE64.decode(body_base64) else {
            return (400, json!({"error": "invalid_body"}));
        };
        let verify_cwd = job
            .front_matter
            .cwd
            .as_deref()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| self.state_jobs_dir.clone());

        if !webhook::verify_request(
            webhook_cfg,
            &hook.secret,
            method,
            url,
            &headers,
            &raw_body,
            &verify_cwd,
        )
        .await
        {
            return (401, json!({"error": "unauthorized"}));
        }

        let payload = TriggerPayload {
            kind: "webhook".into(),
            detail: Some(method.to_owned()),
            webhook_body: Some(raw_body),
            webhook_headers: Some(headers),
            ..Default::default()
        };
        match self.enqueue_trigger(job, payload, false).await {
            Ok(run) if run.state == "skipped" => (
                200,
                json!({
                    "accepted": false,
                    "runId": run.id,
                    "state": run.state,
                    "reason": run.error.or(run.summary),
                }),
            ),
            Ok(run) => (
                202,
                json!({
                    "accepted": true,
                    "runId": run.id,
                    "state": run.state,
                }),
            ),
            Err(error) => (500, json!({"error": error.user_message()})),
        }
    }

    /// Evaluates run controls and gate, creates a `job_runs` record, and starts or queues execution.
    pub async fn enqueue_trigger(
        self: &Arc<Self>,
        job: LoadedJob,
        payload: TriggerPayload,
        skip_gate: bool,
    ) -> DaemonResult<LocalJobRunRecord> {
        self.admit(job, payload, skip_gate, None).await
    }

    async fn admit(
        self: &Arc<Self>,
        job: LoadedJob,
        mut payload: TriggerPayload,
        skip_gate: bool,
        scheduled: Option<store::TriggerStateRow>,
    ) -> DaemonResult<LocalJobRunRecord> {
        let run_id = Uuid::now_v7();
        let cwd_opt = match job.front_matter.cwd.clone() {
            Some(cwd) if !cwd.trim().is_empty() => Some(cwd),
            _ if job.front_matter.target == JobTargetKind::Pane => {
                let anchor_cwd = store::load_pane_anchor(&self.pool, job.id, job.front_matter.pane)
                    .await?
                    .and_then(|a| a.cwd)
                    .filter(|c| !c.trim().is_empty());
                if anchor_cwd.is_some() {
                    anchor_cwd
                } else if let Some(pane_id) = job.front_matter.pane {
                    self.agents
                        .job_pane_info(pane_id)
                        .await
                        .and_then(|info| info.cwd)
                        .filter(|c| !c.trim().is_empty())
                } else {
                    None
                }
            }
            _ => None,
        };

        let fm = &job.front_matter;
        let expires = fm
            .expires_at
            .as_deref()
            .map(schedule::parse_timestamp)
            .transpose()?;
        let timezone = fm.schedule.as_ref().and_then(|s| s.timezone.as_deref());
        let midnight = |now| schedule::start_of_today_unix(timezone, now);
        let skip_reason = |usage: &store::RunUsage, now| -> Option<Message> {
            if payload.depth > MAX_CHAIN_DEPTH {
                return Some(
                    stoa_protocol::agent_text!(
                        "daemon.jobs.skip.chainTooDeep",
                        limit = MAX_CHAIN_DEPTH
                    )
                    .into(),
                );
            }
            if expires.is_some_and(|end| now >= end) {
                return Some(stoa_protocol::agent_text!("daemon.jobs.skip.expired").into());
            }
            if let Some(limit) = fm.max_runs
                && usage.total >= i64::from(limit)
            {
                return Some(
                    stoa_protocol::agent_text!("daemon.jobs.skip.maxRuns", limit = limit).into(),
                );
            }
            if let Some(limit) = fm.daily_limit
                && usage.today >= i64::from(limit)
            {
                return Some(
                    stoa_protocol::agent_text!("daemon.jobs.skip.dailyLimit", limit = limit).into(),
                );
            }
            if usage.occupied && fm.overlap == OverlapPolicy::Skip {
                return Some(stoa_protocol::agent_text!("daemon.jobs.skip.overlap").into());
            }
            None
        };

        // Avoid running an unnecessary gate, but never hold a database lock while it runs.
        let mut skipped = None;
        let mut gate_result = None;
        if !skip_gate && let Some(gate_cfg) = &fm.gate {
            let now = unix_now();
            let usage = store::run_usage(&self.pool, job.id, midnight(now)).await?;
            skipped = skip_reason(&usage, now);
            if skipped.is_none() {
                let _gate_guard = GateRunGuard::acquire(self).await;
                let default_cwd = cwd_opt
                    .as_deref()
                    .map(PathBuf::from)
                    .filter(|p| p.is_dir())
                    .unwrap_or_else(|| {
                        directories::BaseDirs::new()
                            .map(|b| b.home_dir().to_path_buf())
                            .unwrap_or_else(|| PathBuf::from("."))
                    });
                match gate::run_gate(gate_cfg, &default_cwd).await {
                    Ok(result) => gate_result = Some((gate_cfg, result)),
                    Err(error) => {
                        skipped = Some(
                            stoa_protocol::agent_text!(
                                "daemon.jobs.skip.gateError",
                                error =
                                    stoa_text::sync_scope(stoa_text::Language::system(), || error
                                        .user_message())
                            )
                            .into(),
                        );
                    }
                }
            }
        }

        // The same write transaction assigns the number, checks capacity and reserves the run.
        // Other triggers can have finished a gate at the same time.
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = unix_now();
        let usage = store::run_usage(&mut *tx, job.id, midnight(now)).await?;
        if let Some(next) = scheduled {
            let previous = store::load_trigger_state(&mut *tx, job.id).await?;
            let current =
                schedule::evaluate_time_trigger(&job, previous.as_ref(), next.updated_at)?;
            if !current.is_some_and(|eval| eval.should_fire && eval.next_state == next) {
                return Err(DaemonError::configuration(
                    "job schedule changed during admission",
                ));
            }
            store::save_trigger_state(&mut *tx, &next).await?;
        }
        if let Some((gate, result)) = gate_result {
            match gate::record_gate(&mut tx, job.id, gate, result, now).await? {
                GateOutcome::Passed { output } => payload.gate_output = Some(output),
                GateOutcome::Skipped { reason } => skipped = Some(reason),
            }
        }
        let run_number = usage.next_number;
        let reason = skipped.or_else(|| skip_reason(&usage, now));
        let admitted = reason.is_none();
        let (summary, summary_localized) = reason.as_ref().map(store::run_text).unzip();
        let finished = reason.as_ref().map(|_| now);
        let record = LocalJobRunRecord {
            id: run_id,
            job_id: job.id,
            job_name: job.name().to_owned(),
            run_number,
            trigger_kind: payload.kind.clone(),
            trigger_detail: payload.detail.clone(),
            target_kind: job.front_matter.target.as_str().into(),
            state: if admitted { "queued" } else { "skipped" }.into(),
            pane_id: None,
            workspace_id: None,
            tab_id: None,
            cwd: cwd_opt,
            worktree_path: None,
            exit_code: None,
            summary,
            summary_localized: summary_localized.flatten(),
            error: None,
            error_localized: None,
            started_at: format_local_rfc3339(now),
            finished_at: finished.map(format_local_rfc3339),
        };
        store::insert_run(&mut *tx, &record, now, finished, payload.depth).await?;
        store::prune_old_runs(&mut *tx, job.id).await?;
        tx.commit().await?;
        let disable = expires.is_some_and(|end| now >= end)
            || (admitted && fm.once.is_some() && fm.schedule.is_none())
            || fm
                .max_runs
                .is_some_and(|limit| usage.total + i64::from(admitted) >= i64::from(limit));
        if disable && let Err(error) = self.disable_job_on_disk(&job).await {
            tracing::error!(%error, job_id = %job.id, "failed to disable job after admission");
        }
        if !admitted {
            self.notify_changed();
            return Ok(record);
        }

        {
            let mut state = self.state.lock().await;
            state.queue.push_back(QueuedRun {
                job,
                run_id,
                run_number,
                payload,
            });
        }
        self.notify_changed();
        self.drain_queue().await;
        Ok(record)
    }

    async fn effective_active_runs(&self) -> usize {
        let active_panes: Vec<Option<PaneId>> = {
            self.state
                .lock()
                .await
                .active
                .values()
                .map(|r| r.pane_id)
                .collect()
        };
        let mut count = 0usize;
        for pane in active_panes {
            let waiting_approval = match pane {
                Some(pane_id) => self
                    .agents
                    .job_pane_info(pane_id)
                    .await
                    .is_some_and(|info| info.waiting_approval),
                None => false,
            };
            if !waiting_approval {
                count += 1;
            }
        }
        count
    }

    async fn drain_queue(self: &Arc<Self>) {
        // Capacity checks await Pane state. Only one dispatcher may claim the last slot.
        let _dispatch = self.dispatch.lock().await;
        loop {
            if self.effective_active_runs().await >= MAX_CONCURRENT_RUNS {
                break;
            }
            let next = {
                let mut state = self.state.lock().await;
                let mut chosen_index = None;
                let draining = self.draining_for_upgrade.load(Ordering::Acquire);
                for (index, item) in state.queue.iter().enumerate() {
                    let job = &item.job;
                    if draining && job.front_matter.target == JobTargetKind::Command {
                        continue;
                    }
                    let overlap = job.front_matter.overlap;
                    if overlap != OverlapPolicy::Parallel && state.active_count_for_job(job.id) > 0
                    {
                        continue;
                    }
                    chosen_index = Some(index);
                    break;
                }
                chosen_index.and_then(|idx| {
                    let queued = state.queue.remove(idx)?;
                    let job = &queued.job;
                    let rejection = state.rejection(job);
                    if rejection.is_none() {
                        state.active.insert(
                            queued.run_id,
                            ActiveRun {
                                job_id: job.id,
                                pane_id: None,
                                target_kind: job.front_matter.target,
                            },
                        );
                    }
                    Some((queued, rejection))
                })
            };

            let Some((queued, rejection)) = next else {
                break;
            };
            if let Some(reason) = rejection {
                if let Err(error) = store::update_run(
                    &self.pool,
                    queued.run_id,
                    "failed",
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(&reason),
                    Some(unix_now()),
                )
                .await
                {
                    tracing::error!(%error, run_id = %queued.run_id, "failed to record rejected queued run");
                }
                self.notify_changed();
                continue;
            };

            self.notify_changed();
            let service = Arc::clone(self);
            tokio::spawn(async move {
                service.run_admitted(queued).await;
            });
        }
    }

    fn run_admitted(
        self: Arc<Self>,
        queued: QueuedRun,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async move {
            let job = queued.job;
            let job_state_dir = self.state_jobs_dir.join(job.id.to_string());
            let run_id = queued.run_id;
            let outcome = execute_job_run(
                &self,
                &job,
                run_id,
                queued.run_number,
                &queued.payload,
                &job_state_dir,
            )
            .await;

            self.finish_active_run(job.id, job.name(), run_id, queued.payload.depth, outcome)
                .await;
        })
    }

    async fn finish_active_run(
        self: &Arc<Self>,
        job_id: Uuid,
        job_name: &str,
        run_id: Uuid,
        depth: u32,
        outcome: RunOutcome,
    ) {
        let finished_at = unix_now();
        if let Err(error) = store::update_run(
            &self.pool,
            run_id,
            outcome.state,
            outcome.pane_id,
            outcome.workspace_id,
            outcome.tab_id,
            outcome.worktree_path.as_deref(),
            outcome.exit_code,
            outcome.summary.as_deref(),
            outcome.error.as_ref(),
            Some(finished_at),
        )
        .await
        {
            tracing::error!(%error, %run_id, "failed to record completed job run");
        } else if let Err(error) = store::prune_old_runs(&self.pool, job_id).await {
            tracing::error!(%error, %job_id, "failed to prune completed job runs");
        }

        {
            let mut state = self.state.lock().await;
            state.active.remove(&run_id);
            state
                .self_write_until
                .insert(job_id, Instant::now() + SELF_WRITE_GRACE);
        }
        self.drain_notify.notify_waiters();
        self.notify_changed();

        // Fire downstream `jobTrigger` jobs.
        let downstream: Vec<LoadedJob> = {
            let state = self.state.lock().await;
            state
                .jobs
                .iter()
                .filter(|candidate| {
                    candidate.enabled()
                        && candidate.id != job_id
                        && candidate
                            .front_matter
                            .job_trigger
                            .as_ref()
                            .is_some_and(|jt| {
                                let matches_source = jt.job.eq_ignore_ascii_case(job_name)
                                    || Uuid::parse_str(jt.job.trim()).ok() == Some(job_id);
                                let matches_event = match jt.on {
                                    JobChainEvent::Completed => outcome.state == "completed",
                                    JobChainEvent::Failed => outcome.state == "failed",
                                    JobChainEvent::Any => true,
                                };
                                matches_source && matches_event
                            })
                })
                .cloned()
                .collect()
        };
        for next_job in downstream {
            let service = Arc::clone(self);
            let payload = TriggerPayload {
                kind: "job".into(),
                detail: Some(format!("{job_name} ({})", outcome.state)),
                depth: depth + 1,
                ..Default::default()
            };
            tokio::spawn(async move {
                if let Err(error) = service.enqueue_trigger(next_job, payload, false).await {
                    tracing::error!(%error, %run_id, "downstream job admission failed");
                }
            });
        }

        self.wake.notify_one();
    }

    async fn disable_job_on_disk(&self, job: &LoadedJob) -> DaemonResult<()> {
        let _definitions = self.definitions.lock().await;
        let mut updated = job.front_matter.clone();
        updated.enabled = false;
        let rendered = render_job_markdown(&updated, &job.body)?;
        job.replace(&rendered)?;
        let mut state = self.state.lock().await;
        if let Some(entry) = state
            .jobs
            .iter_mut()
            .find(|j| j.id == job.id && j.source == job.source)
        {
            entry.front_matter.enabled = false;
            entry.source = rendered.into();
        }
        drop(state);
        self.notify_changed();
        Ok(())
    }

    // --- Local CLI RPC handlers ---

    pub async fn cli_path(&self) -> LocalJobPathResponse {
        LocalJobPathResponse {
            config_dir: self.config_jobs_dir.clone(),
            state_dir: self.state_jobs_dir.clone(),
        }
    }

    pub async fn cli_list(&self) -> DaemonResult<LocalJobListResponse> {
        self.try_reload_from_disk().await?;
        let (jobs, invalid, active_counts) = {
            let state = self.state.lock().await;
            let mut counts = HashMap::<Uuid, usize>::new();
            for active in state.active.values() {
                *counts.entry(active.job_id).or_default() += 1;
            }
            (state.jobs.clone(), state.invalid.clone(), counts)
        };
        let mut summaries = Vec::with_capacity(jobs.len());
        for job in &jobs {
            summaries.push(
                self.build_job_summary(job, active_counts.get(&job.id).copied().unwrap_or(0))
                    .await?,
            );
        }
        Ok(LocalJobListResponse {
            jobs_dir: self.config_jobs_dir.clone(),
            state_dir: self.state_jobs_dir.clone(),
            jobs: summaries,
            invalid: invalid
                .into_iter()
                .map(|i| LocalInvalidJobFile {
                    path: i.path,
                    error: i.error.to_string(),
                })
                .collect(),
        })
    }

    pub async fn cli_show(&self, req: LocalJobShowRequest) -> DaemonResult<LocalJobShowResponse> {
        self.try_reload_from_disk().await?;
        let (job, active_runs) = {
            let state = self.state.lock().await;
            let job = state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?;
            let active = state.active_count_for_job(job.id);
            (job, active)
        };
        let summary = self.build_job_summary(&job, active_runs).await?;
        let gate_state = store::load_gate_summary(&self.pool, job.id).await?;
        let (webhook_url, webhook_auth) = match &job.front_matter.webhook {
            Some(cfg) => {
                let hook = store::load_hook_by_job(&self.pool, job.id).await?;
                let url = hook
                    .map(|h| webhook::webhook_url(&self.server_url, self.daemon_id, &h.hook_id));
                (url, Some(webhook::auth_mode_label(cfg)))
            }
            None => (None, None),
        };
        let pane_anchor =
            store::load_pane_anchor(&self.pool, job.id, job.front_matter.pane).await?;
        let recent_runs = store::list_runs(&self.pool, Some(job.id), 10).await?;
        let front_matter = serde_json::to_value(&job.front_matter)?;
        Ok(LocalJobShowResponse {
            job: summary,
            front_matter,
            body: job.body,
            gate_state,
            webhook_url,
            webhook_auth,
            pane_anchor,
            recent_runs,
        })
    }

    pub async fn cli_create(
        &self,
        peer_pid: Option<u32>,
        req: LocalJobCreateRequest,
    ) -> DaemonResult<LocalJobCreateResponse> {
        self.try_reload_from_disk().await?;
        let now = unix_now();
        let (mut fm, body) = if let Some(raw) = &req.raw_markdown {
            definition::parse_job_markdown(raw)?
        } else {
            self.build_front_matter_from_request(peer_pid, &req, now)
                .await?
        };
        let id = fm.id.unwrap_or_else(Uuid::now_v7);
        fm.id = Some(id);
        validate_job(&fm, &body)?;

        // Check name/id uniqueness against existing jobs.
        {
            let state = self.state.lock().await;
            if state.jobs.iter().any(|j| j.id == id) {
                return Err(DaemonError::configuration(format!(
                    "a job with id `{id}` already exists"
                )));
            }
            if state
                .jobs
                .iter()
                .any(|j| j.name().eq_ignore_ascii_case(&fm.name))
            {
                return Err(DaemonError::configuration(format!(
                    "a job named `{}` already exists",
                    fm.name
                )));
            }
        }

        std::fs::create_dir_all(&self.config_jobs_dir)?;
        let stem = req
            .slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| slug_for_name(s, id))
            .unwrap_or_else(|| slug_for_name(&fm.name, id));
        let mut path = self.config_jobs_dir.join(format!("{stem}.md"));
        if path.exists() {
            let short = &id.simple().to_string()[..8];
            path = self.config_jobs_dir.join(format!("{stem}-{short}.md"));
        }

        let rendered = render_job_markdown(&fm, &body)?;
        crate::files::atomic_write(&path, rendered.as_bytes(), false)?;

        // If target is `pane`, snapshot its Workspace / provider / native session anchor now.
        if fm.target == JobTargetKind::Pane
            && let Some(pane_id) = fm.pane
        {
            self.capture_pane_anchor(id, pane_id, now).await?;
        }

        // If webhook is configured, generate hook ID + secret in SQLite immediately.
        let webhook_resp = if let Some(webhook_cfg) = &fm.webhook {
            let hook = webhook::ensure_hook(&self.pool, id, false, now).await?;
            Some(LocalJobHookResponse {
                job_id: id,
                job_name: fm.name.clone(),
                url: webhook::webhook_url(&self.server_url, self.daemon_id, &hook.hook_id),
                hook_id: hook.hook_id,
                secret: hook.secret,
                auth_mode: webhook::auth_mode_label(webhook_cfg),
            })
        } else {
            None
        };

        self.try_reload_from_disk().await?;
        let loaded = {
            let state = self.state.lock().await;
            state
                .jobs
                .iter()
                .find(|j| j.id == id)
                .cloned()
                .ok_or_else(|| DaemonError::configuration("created job failed to reload"))?
        };
        // Initialize schedule trigger state immediately so `nextRunAt` shows up right away.
        self.refresh_schedule(&loaded, now).await?;
        self.wake.notify_one();

        let summary = self.build_job_summary(&loaded, 0).await?;
        Ok(LocalJobCreateResponse {
            job: summary,
            webhook: webhook_resp,
        })
    }

    pub async fn cli_update(
        &self,
        peer_pid: Option<u32>,
        req: LocalJobUpdateRequest,
    ) -> DaemonResult<LocalJobCreateResponse> {
        self.try_reload_from_disk().await?;
        let now = unix_now();
        let existing = {
            let state = self.state.lock().await;
            state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?
        };
        let id = existing.id;
        let prev_pane = existing.front_matter.pane;
        let (mut fm, body) = if let Some(raw) = &req.raw_markdown {
            let (mut fm, body) = definition::parse_job_markdown(raw)?;
            fm.id = Some(id);
            (fm, body)
        } else {
            self.apply_update_to_job(&existing, peer_pid, &req, now)
                .await?
        };
        fm.id = Some(id);
        validate_job(&fm, &body)?;

        // Check name uniqueness against other jobs.
        {
            let state = self.state.lock().await;
            if state
                .jobs
                .iter()
                .any(|j| j.id != id && j.name().eq_ignore_ascii_case(&fm.name))
            {
                return Err(DaemonError::configuration(format!(
                    "a job named `{}` already exists",
                    fm.name
                )));
            }
        }

        let rendered = render_job_markdown(&fm, &body)?;
        let definitions = self.definitions.lock().await;
        let delivery = self.lock_delivery(id).await;
        existing.replace(&rendered)?;
        if let Err(error) = self.publish_definitions(&definitions, Some(id)).await {
            // The file was replaced. Do not keep delivering to a detached
            // target if the subsequent scan could not be published.
            if existing.front_matter.target == JobTargetKind::Pane
                && (fm.target != JobTargetKind::Pane || prev_pane != fm.pane)
            {
                self.state.lock().await.jobs.retain(|job| job.id != id);
                self.notify_changed();
            }
            return Err(error);
        }
        drop(definitions);

        // Refresh pane anchor if target is `pane` and pane changed or anchor is missing.
        if fm.target == JobTargetKind::Pane
            && let Some(pane_id) = fm.pane
        {
            let has_anchor = store::load_pane_anchor(&self.pool, id, Some(pane_id))
                .await?
                .is_some();
            if prev_pane != Some(pane_id) || !has_anchor {
                self.capture_pane_anchor(id, pane_id, now).await?;
            }
        }

        drop(delivery);

        // Preserve existing webhook secret/URL when webhook stays enabled; generate if newly added.
        let webhook_resp = if let Some(webhook_cfg) = &fm.webhook {
            let hook = webhook::ensure_hook(&self.pool, id, false, now).await?;
            Some(LocalJobHookResponse {
                job_id: id,
                job_name: fm.name.clone(),
                url: webhook::webhook_url(&self.server_url, self.daemon_id, &hook.hook_id),
                hook_id: hook.hook_id,
                secret: hook.secret,
                auth_mode: webhook::auth_mode_label(webhook_cfg),
            })
        } else {
            None
        };

        let (loaded, active) = {
            let state = self.state.lock().await;
            let loaded = state
                .jobs
                .iter()
                .find(|j| j.id == id)
                .cloned()
                .ok_or_else(|| DaemonError::configuration("updated job failed to reload"))?;
            let active = state.active_count_for_job(id);
            (loaded, active)
        };
        self.refresh_schedule(&loaded, now).await?;
        self.wake.notify_one();

        let summary = self.build_job_summary(&loaded, active).await?;
        Ok(LocalJobCreateResponse {
            job: summary,
            webhook: webhook_resp,
        })
    }

    pub async fn cli_set_enabled(
        &self,
        req: LocalJobSetEnabledRequest,
    ) -> DaemonResult<LocalJobSummaryResponse> {
        self.try_reload_from_disk().await?;
        let job = {
            let state = self.state.lock().await;
            state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?
        };
        let mut fm = job.front_matter.clone();
        fm.enabled = req.enabled;
        let rendered = render_job_markdown(&fm, &job.body)?;
        job.replace(&rendered)?;
        self.try_reload_from_disk().await?;
        let (updated, active) = {
            let state = self.state.lock().await;
            let updated = state
                .jobs
                .iter()
                .find(|j| j.id == job.id)
                .cloned()
                .ok_or_else(|| DaemonError::configuration("job disappeared after update"))?;
            let active = state.active_count_for_job(job.id);
            (updated, active)
        };
        if req.enabled {
            let now = unix_now();
            self.refresh_schedule(&updated, now).await?;
        }
        self.wake.notify_one();
        self.notify_changed();
        Ok(LocalJobSummaryResponse {
            job: self.build_job_summary(&updated, active).await?,
        })
    }

    pub async fn cli_run(
        self: &Arc<Self>,
        req: LocalJobRunRequest,
    ) -> DaemonResult<LocalJobRunResponse> {
        self.try_reload_from_disk().await?;
        let job = {
            let state = self.state.lock().await;
            state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?
        };
        let payload = TriggerPayload {
            kind: "manual".into(),
            detail: None,
            ..Default::default()
        };
        let run = self.enqueue_trigger(job, payload, req.skip_gate).await?;
        Ok(LocalJobRunResponse { run })
    }

    pub async fn cli_runs(&self, req: LocalJobRunsRequest) -> DaemonResult<LocalJobRunsResponse> {
        self.try_reload_from_disk().await?;
        let job_id = match req.name_or_id.as_deref() {
            Some(name_or_id) => {
                let state = self.state.lock().await;
                let job = state
                    .find_job(name_or_id)
                    .ok_or_else(|| DaemonError::remote(format!("job not found: {name_or_id}")))?;
                Some(job.id)
            }
            None => None,
        };
        let runs = store::list_runs(&self.pool, job_id, req.limit).await?;
        Ok(LocalJobRunsResponse { runs })
    }

    pub async fn cli_hook(&self, req: LocalJobHookRequest) -> DaemonResult<LocalJobHookResponse> {
        self.try_reload_from_disk().await?;
        let job = {
            let state = self.state.lock().await;
            state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?
        };
        let Some(webhook_cfg) = &job.front_matter.webhook else {
            return Err(DaemonError::configuration(format!(
                "job `{}` does not have a webhook trigger configured",
                job.name()
            )));
        };
        let hook = webhook::ensure_hook(&self.pool, job.id, req.rotate, unix_now()).await?;
        Ok(LocalJobHookResponse {
            job_id: job.id,
            job_name: job.name().to_owned(),
            url: webhook::webhook_url(&self.server_url, self.daemon_id, &hook.hook_id),
            hook_id: hook.hook_id,
            secret: hook.secret,
            auth_mode: webhook::auth_mode_label(webhook_cfg),
        })
    }

    async fn delete_loaded_job(&self, job: &LoadedJob) -> DaemonResult<()> {
        let definitions = self.definitions.lock().await;
        let _delivery = self.lock_delivery(job.id).await;
        job.remove()?;
        {
            let mut state = self.state.lock().await;
            state.jobs.retain(|current| current.id != job.id);
            state.queue.retain(|item| item.job.id != job.id);
        }
        self.wake.notify_one();
        self.notify_changed();
        store::delete_job_records(&self.pool, job.id).await?;
        self.publish_definitions(&definitions, Some(job.id)).await?;
        Ok(())
    }

    pub async fn cli_delete(
        &self,
        req: LocalJobDeleteRequest,
    ) -> DaemonResult<LocalJobDeleteResponse> {
        self.try_reload_from_disk().await?;
        let job = {
            let state = self.state.lock().await;
            state
                .find_job(&req.name_or_id)
                .cloned()
                .ok_or_else(|| DaemonError::remote(format!("job not found: {}", req.name_or_id)))?
        };
        self.delete_loaded_job(&job).await?;
        Ok(LocalJobDeleteResponse {
            id: job.id,
            name: job.name().to_owned(),
            path: job.path,
        })
    }

    async fn build_job_summary(
        &self,
        job: &LoadedJob,
        active_runs: usize,
    ) -> DaemonResult<LocalJobSummary> {
        let trigger_state = store::load_trigger_state(&self.pool, job.id).await?;
        let recent = store::list_runs(&self.pool, Some(job.id), 1).await?;
        let last_run = recent.first();
        let total_runs = store::count_non_skipped_runs(&self.pool, job.id).await?;
        Ok(LocalJobSummary {
            id: job.id,
            name: job.name().to_owned(),
            enabled: job.enabled(),
            path: job.path.clone(),
            triggers: job.trigger_summaries(),
            has_gate: job.front_matter.gate.is_some(),
            target: job.target_summary(),
            cwd: job.front_matter.cwd.clone(),
            workspace: job.front_matter.workspace.clone(),
            next_run_at: job
                .enabled()
                .then(|| trigger_state.and_then(|s| s.next_fire_at))
                .flatten()
                .map(format_local_rfc3339),
            last_run_at: last_run.map(|r| r.started_at.clone()),
            last_run_state: last_run.map(|r| r.state.clone()),
            active_runs,
            total_runs,
        })
    }

    // --- Remote Host Jobs status board RPC handlers ---

    /// Computes lightweight job status counts for sidebar indicators.
    pub async fn host_jobs_summary(&self) -> DaemonResult<HostJobsSummary> {
        let (jobs, invalid_len, running) = {
            let state = self.state.lock().await;
            (
                state.jobs.clone(),
                state.invalid.len(),
                state.active.len() + state.queue.len(),
            )
        };
        let mut enabled = 0u32;
        let mut failed = 0u32;
        for job in &jobs {
            if job.enabled() {
                enabled = enabled.saturating_add(1);
            }
            if job.enabled() || job.front_matter.once.is_some() {
                let recent = store::list_runs(&self.pool, Some(job.id), 1).await?;
                if recent.first().is_some_and(|run| run.state == "failed") {
                    failed = failed.saturating_add(1);
                }
            }
        }
        Ok(HostJobsSummary {
            total: u32::try_from(jobs.len()).unwrap_or(u32::MAX),
            enabled,
            running: u32::try_from(running).unwrap_or(u32::MAX),
            failed,
            invalid: u32::try_from(invalid_len).unwrap_or(u32::MAX),
        })
    }

    /// Handles a stateless status board query or emergency control action from the Server.
    pub async fn handle_host_jobs(
        self: &Arc<Self>,
        action: HostJobsAction,
    ) -> DaemonResult<HostJobsResponse> {
        match action {
            HostJobsAction::List => {
                self.try_reload_from_disk().await?;
                let (jobs, invalid, active_counts) = {
                    let state = self.state.lock().await;
                    let mut counts = HashMap::<Uuid, usize>::new();
                    for job in &state.jobs {
                        counts.insert(job.id, state.active_or_queued_count_for_job(job.id));
                    }
                    (state.jobs.clone(), state.invalid.clone(), counts)
                };
                let mut summaries = Vec::with_capacity(jobs.len());
                for job in &jobs {
                    let active = active_counts.get(&job.id).copied().unwrap_or(0);
                    summaries.push(self.build_host_job_summary(job, active).await?);
                }
                Ok(HostJobsResponse::List {
                    jobs_dir: self.config_jobs_dir.to_string_lossy().into_owned(),
                    jobs: summaries,
                    invalid: invalid
                        .into_iter()
                        .map(|item| HostInvalidJobFile {
                            path: item.path.to_string_lossy().into_owned(),
                            // Rendered in the asking device's language.
                            error: item.error.to_string(),
                        })
                        .collect(),
                })
            }
            HostJobsAction::Show { job_id } => {
                self.try_reload_from_disk().await?;
                let (job, active) = {
                    let state = self.state.lock().await;
                    let job = state
                        .jobs
                        .iter()
                        .find(|j| j.id == job_id)
                        .cloned()
                        .ok_or_else(|| {
                            DaemonError::said(stoa_protocol::agent_text!("daemon.jobs.notFound"))
                        })?;
                    let active = state.active_or_queued_count_for_job(job.id);
                    (job, active)
                };
                let summary = self.build_host_job_summary(&job, active).await?;
                let gate_state = store::load_gate_summary(&self.pool, job.id)
                    .await?
                    .map(|gs| HostJobGateState {
                        last_checked_at: gs.last_checked_at,
                        last_outcome: gs.last_outcome,
                    });
                // Webhook URLs and secrets remain CLI-only (`stoa job hook`).
                let webhook_auth = job
                    .front_matter
                    .webhook
                    .as_ref()
                    .map(webhook::auth_mode_label);
                let recent_runs = store::list_runs(&self.pool, Some(job.id), 20)
                    .await?
                    .into_iter()
                    .map(host_job_run_from_local)
                    .collect();
                let gate = job.front_matter.gate.as_ref().map(|cfg| HostJobGateConfig {
                    command: cfg.command.clone(),
                    when: gate_when_label(cfg.when).to_owned(),
                    cwd: cfg.cwd.clone(),
                    timeout: cfg.timeout.clone(),
                });
                let isolation = match job.front_matter.isolation {
                    IsolationKind::None => None,
                    IsolationKind::Worktree => Some("worktree".to_owned()),
                };
                Ok(HostJobsResponse::Show {
                    detail: Box::new(HostJobDetail {
                        job: summary,
                        target_kind: job.front_matter.target.as_str().to_owned(),
                        agent: job.front_matter.agent.clone(),
                        model: job.front_matter.model.clone(),
                        mode: job.front_matter.mode.clone(),
                        effort: job.front_matter.effort.clone(),
                        isolation,
                        command: job.front_matter.command.clone(),
                        overlap: overlap_label(job.front_matter.overlap).to_owned(),
                        daily_limit: job.front_matter.daily_limit,
                        max_runs: job.front_matter.max_runs,
                        expires_at: job.front_matter.expires_at.clone(),
                        gate,
                        gate_state,
                        webhook_auth,
                        body: job.body,
                        recent_runs,
                    }),
                })
            }
            HostJobsAction::SetEnabled { job_id, enabled } => {
                self.cli_set_enabled(LocalJobSetEnabledRequest {
                    name_or_id: job_id.to_string(),
                    enabled,
                })
                .await?;
                let (updated, active) = {
                    let state = self.state.lock().await;
                    let updated = state
                        .jobs
                        .iter()
                        .find(|j| j.id == job_id)
                        .cloned()
                        .ok_or_else(|| {
                            DaemonError::said(stoa_protocol::agent_text!("daemon.jobs.notFound"))
                        })?;
                    let active = state.active_or_queued_count_for_job(job_id);
                    (updated, active)
                };
                Ok(HostJobsResponse::SetEnabled {
                    job: self.build_host_job_summary(&updated, active).await?,
                })
            }
            HostJobsAction::Run { job_id, skip_gate } => {
                let response = self
                    .cli_run(LocalJobRunRequest {
                        name_or_id: job_id.to_string(),
                        skip_gate,
                    })
                    .await?;
                Ok(HostJobsResponse::Run {
                    run: host_job_run_from_local(response.run),
                })
            }
            HostJobsAction::Delete { job_id } => {
                self.try_reload_from_disk().await?;
                let job = {
                    let state = self.state.lock().await;
                    state
                        .jobs
                        .iter()
                        .find(|j| j.id == job_id)
                        .cloned()
                        .ok_or_else(|| {
                            DaemonError::said(stoa_protocol::agent_text!("daemon.jobs.notFound"))
                        })?
                };
                self.delete_loaded_job(&job).await?;
                Ok(HostJobsResponse::Delete { job_id })
            }
        }
    }

    async fn build_host_job_summary(
        &self,
        job: &LoadedJob,
        active_runs: usize,
    ) -> DaemonResult<HostJobSummary> {
        let trigger_state = store::load_trigger_state(&self.pool, job.id).await?;
        let recent = store::list_runs(&self.pool, Some(job.id), 1).await?;
        let last_run = recent.first();
        let total_runs = store::count_non_skipped_runs(&self.pool, job.id).await?;
        let pane_id = if job.front_matter.target == JobTargetKind::Pane {
            store::load_pane_anchor(&self.pool, job.id, job.front_matter.pane)
                .await?
                .map(|anchor| anchor.pane_id)
                .or(job.front_matter.pane)
        } else {
            last_run.and_then(|run| run.pane_id)
        };
        Ok(HostJobSummary {
            id: job.id,
            name: job.name().to_owned(),
            enabled: job.enabled(),
            path: job.path.to_string_lossy().into_owned(),
            triggers: job.trigger_summaries(),
            has_gate: job.front_matter.gate.is_some(),
            target: job.target_summary(),
            pane_id,
            cwd: job.front_matter.cwd.clone(),
            workspace: job.front_matter.workspace.clone(),
            next_run_at: job
                .enabled()
                .then(|| trigger_state.and_then(|s| s.next_fire_at))
                .flatten()
                .map(format_local_rfc3339),
            last_run_at: last_run.map(|r| r.started_at.clone()),
            last_run_state: last_run.map(|r| r.state.clone()),
            last_run_summary: last_run.and_then(|r| r.summary.clone()),
            last_run_summary_localized: last_run.and_then(|r| r.summary_localized.clone()),
            last_run_error: last_run.and_then(|r| r.error.clone()),
            last_run_error_localized: last_run.and_then(|r| r.error_localized.clone()),
            active_runs: u32::try_from(active_runs).unwrap_or(u32::MAX),
            total_runs: u64::try_from(total_runs.max(0)).unwrap_or(0),
        })
    }

    async fn capture_pane_anchor(
        &self,
        job_id: Uuid,
        pane_id: PaneId,
        now: i64,
    ) -> DaemonResult<()> {
        let info = self.agents.job_pane_info(pane_id).await;
        let workspace_id = self.agents.pane_workspace_id(pane_id).await.ok().flatten();
        let anchor = LocalJobPaneAnchor {
            pane_id,
            workspace_id,
            provider: info.as_ref().map(|i| i.provider.clone()),
            provider_session_id: info.as_ref().and_then(|i| i.provider_session_id.clone()),
            cwd: info.as_ref().and_then(|i| i.cwd.clone()),
        };
        store::save_pane_anchor(&self.pool, job_id, pane_id, &anchor, now).await
    }

    async fn build_front_matter_from_request(
        &self,
        peer_pid: Option<u32>,
        req: &LocalJobCreateRequest,
        now: i64,
    ) -> DaemonResult<(JobFrontMatter, String)> {
        let name = req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DaemonError::configuration("--name is required"))?
            .to_owned();

        let schedule = if req.cron.is_some() || req.every.is_some() {
            let catch_up = match req.catch_up.as_deref() {
                None | Some("auto") => CatchUpPolicy::Auto,
                Some("skip") => CatchUpPolicy::Skip,
                Some(other) => {
                    return Err(DaemonError::configuration(format!(
                        "invalid --catch-up `{other}` (expected `auto` or `skip`)"
                    )));
                }
            };
            Some(ScheduleTrigger {
                cron: req.cron.clone(),
                every: req.every.clone(),
                timezone: req.timezone.clone(),
                catch_up,
            })
        } else {
            None
        };

        let once = match req.at.as_deref() {
            Some(raw) => Some(OnceTrigger {
                at: schedule::resolve_once_input(raw, now)?,
            }),
            None => None,
        };

        let file = match &req.watch_path {
            Some(path) => {
                let events = if req.watch_events.is_empty() {
                    vec![FileEventKind::Create, FileEventKind::Modify]
                } else {
                    req.watch_events
                        .iter()
                        .map(|raw| match raw.trim().to_ascii_lowercase().as_str() {
                            "create" => Ok(FileEventKind::Create),
                            "modify" => Ok(FileEventKind::Modify),
                            "delete" => Ok(FileEventKind::Delete),
                            other => Err(DaemonError::configuration(format!(
                                "invalid --watch-event `{other}` (expected create, modify, delete)"
                            ))),
                        })
                        .collect::<DaemonResult<Vec<_>>>()?
                };
                Some(FileTrigger {
                    path: path.to_string_lossy().into_owned(),
                    glob: req.watch_glob.clone(),
                    events,
                    debounce: req.watch_debounce.clone(),
                })
            }
            None => None,
        };

        let pane_trigger = match req.on_pane.as_deref() {
            Some(raw) => {
                let pane = self
                    .resolve_pane_arg(raw, peer_pid, req.terminal_pane_id, "--on-pane")
                    .await?;
                let on = match req.on_pane_event.as_deref() {
                    None | Some("finished") => PaneTriggerEvent::Finished,
                    Some("failed") => PaneTriggerEvent::Failed,
                    Some("approval") => PaneTriggerEvent::Approval,
                    Some(other) => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --on-pane-event `{other}` (expected finished, failed, approval)"
                        )));
                    }
                };
                Some(PaneTrigger { pane, on })
            }
            None => None,
        };

        let job_trigger = req.after_job.as_deref().map(|job_ref| {
            let on = match req.after_job_event.as_deref() {
                None | Some("completed") => Ok(JobChainEvent::Completed),
                Some("failed") => Ok(JobChainEvent::Failed),
                Some("any") => Ok(JobChainEvent::Any),
                Some(other) => Err(DaemonError::configuration(format!(
                    "invalid --after-job-event `{other}` (expected completed, failed, any)"
                ))),
            };
            on.map(|on| JobChainTrigger {
                job: job_ref.trim().to_owned(),
                on,
            })
        });
        let job_trigger = job_trigger.transpose()?;

        let webhook = if req.webhook || req.webhook_url_only || req.webhook_verify.is_some() {
            Some(WebhookTrigger {
                url_only: req.webhook_url_only,
                verify: req.webhook_verify.clone(),
            })
        } else {
            None
        };

        let gate = match req.gate_command.as_deref() {
            Some(command) => {
                let when = match req.gate_when.as_deref() {
                    None | Some("exit0") => GateWhen::Exit0,
                    Some("changed") => GateWhen::Changed,
                    Some("output") => GateWhen::Output,
                    Some("new") => GateWhen::New,
                    Some(other) => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --gate-when `{other}` (expected exit0, changed, output, new)"
                        )));
                    }
                };
                Some(GateConfig {
                    command: command.to_owned(),
                    when,
                    cwd: req
                        .gate_cwd
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned()),
                    timeout: req.gate_timeout.clone(),
                })
            }
            None => None,
        };

        // Infer target if omitted: --pane -> pane, --command -> command, else open.
        let target = match req.target.as_deref() {
            Some("open") => JobTargetKind::Open,
            Some("pane") => JobTargetKind::Pane,
            Some("command") => JobTargetKind::Command,
            Some(other) => {
                return Err(DaemonError::configuration(format!(
                    "invalid --target `{other}` (expected open, pane, command)"
                )));
            }
            None => {
                if req.pane.is_some() {
                    JobTargetKind::Pane
                } else if req.command.is_some() {
                    JobTargetKind::Command
                } else {
                    JobTargetKind::Open
                }
            }
        };

        let pane = match req.pane.as_deref() {
            Some(raw) => Some(
                self.resolve_pane_arg(raw, peer_pid, req.terminal_pane_id, "--pane")
                    .await?,
            ),
            None => None,
        };

        let isolation = match req.isolation.as_deref() {
            None | Some("none") => IsolationKind::None,
            Some("worktree") => IsolationKind::Worktree,
            Some(other) => {
                return Err(DaemonError::configuration(format!(
                    "invalid --isolation `{other}` (expected none or worktree)"
                )));
            }
        };

        let overlap = match req.overlap.as_deref() {
            None | Some("skip") => OverlapPolicy::Skip,
            Some("queue") => OverlapPolicy::Queue,
            Some("parallel") => OverlapPolicy::Parallel,
            Some(other) => {
                return Err(DaemonError::configuration(format!(
                    "invalid --overlap `{other}` (expected skip, queue, parallel)"
                )));
            }
        };

        let expires_at = match req.expires_at.as_deref() {
            Some(raw) => Some(schedule::resolve_once_input(raw, now)?),
            None => None,
        };

        let fm = JobFrontMatter {
            id: Some(Uuid::now_v7()),
            name,
            enabled: req.enabled.unwrap_or(true),
            schedule,
            once,
            file,
            pane_trigger,
            job_trigger,
            webhook,
            gate,
            target,
            agent: req.agent.clone(),
            cwd: req.cwd.as_ref().map(|p| p.to_string_lossy().into_owned()),
            workspace: req.workspace.clone(),
            model: req.model.clone(),
            mode: req.mode.clone(),
            effort: req.effort.clone(),
            options: req.options.clone(),
            notifications: req.notifications,
            isolation,
            base: req.base.clone(),
            pane,
            command: req.command.clone(),
            overlap,
            daily_limit: req.daily_limit,
            max_runs: req.max_runs,
            expires_at,
        };
        let body = req.body.clone().unwrap_or_default();
        Ok((fm, body))
    }

    async fn apply_update_to_job(
        &self,
        existing: &LoadedJob,
        peer_pid: Option<u32>,
        req: &LocalJobUpdateRequest,
        now: i64,
    ) -> DaemonResult<(JobFrontMatter, String)> {
        let mut fm = existing.front_matter.clone();
        let mut body = existing.body.clone();

        if let Some(name) = req.name.as_deref() {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(DaemonError::configuration("--name cannot be empty"));
            }
            fm.name = trimmed.to_owned();
        }
        if let Some(enabled) = req.enabled {
            fm.enabled = enabled;
        }

        if req.clear_schedule {
            fm.schedule = None;
        } else if req.cron.is_some()
            || req.every.is_some()
            || req.timezone.is_some()
            || req.catch_up.is_some()
        {
            let mut sched = fm.schedule.clone().unwrap_or(ScheduleTrigger {
                cron: None,
                every: None,
                timezone: None,
                catch_up: CatchUpPolicy::Auto,
            });
            if let Some(cron) = &req.cron {
                sched.cron = Some(cron.clone());
                sched.every = None;
            }
            if let Some(every) = &req.every {
                sched.every = Some(every.clone());
                sched.cron = None;
            }
            if let Some(tz) = &req.timezone {
                sched.timezone = Some(tz.clone());
            }
            if let Some(catch_up) = req.catch_up.as_deref() {
                sched.catch_up = match catch_up {
                    "auto" => CatchUpPolicy::Auto,
                    "skip" => CatchUpPolicy::Skip,
                    other => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --catch-up `{other}` (expected `auto` or `skip`)"
                        )));
                    }
                };
            }
            fm.schedule = Some(sched);
        }

        if req.clear_once {
            fm.once = None;
        } else if let Some(raw) = req.at.as_deref() {
            fm.once = Some(OnceTrigger {
                at: schedule::resolve_once_input(raw, now)?,
            });
        }

        if req.clear_watch {
            fm.file = None;
        } else if req.watch_path.is_some()
            || req.watch_glob.is_some()
            || !req.watch_events.is_empty()
            || req.watch_debounce.is_some()
        {
            let mut file = match (&req.watch_path, fm.file.clone()) {
                (Some(path), Some(mut existing_file)) => {
                    existing_file.path = path.to_string_lossy().into_owned();
                    existing_file
                }
                (Some(path), None) => FileTrigger {
                    path: path.to_string_lossy().into_owned(),
                    glob: None,
                    events: vec![FileEventKind::Create, FileEventKind::Modify],
                    debounce: None,
                },
                (None, Some(existing_file)) => existing_file,
                (None, None) => {
                    return Err(DaemonError::configuration(
                        "--watch <PATH> is required when adding a file trigger",
                    ));
                }
            };
            if let Some(glob) = &req.watch_glob {
                file.glob = Some(glob.clone());
            }
            if !req.watch_events.is_empty() {
                file.events = req
                    .watch_events
                    .iter()
                    .map(|raw| match raw.trim().to_ascii_lowercase().as_str() {
                        "create" => Ok(FileEventKind::Create),
                        "modify" => Ok(FileEventKind::Modify),
                        "delete" => Ok(FileEventKind::Delete),
                        other => Err(DaemonError::configuration(format!(
                            "invalid --watch-event `{other}` (expected create, modify, delete)"
                        ))),
                    })
                    .collect::<DaemonResult<Vec<_>>>()?;
            }
            if let Some(debounce) = &req.watch_debounce {
                file.debounce = Some(debounce.clone());
            }
            fm.file = Some(file);
        }

        if req.clear_on_pane {
            fm.pane_trigger = None;
        } else if req.on_pane.is_some() || req.on_pane_event.is_some() {
            let mut pt = match (req.on_pane.as_deref(), fm.pane_trigger.clone()) {
                (Some(raw), existing_pt) => {
                    let pane = self
                        .resolve_pane_arg(raw, peer_pid, req.terminal_pane_id, "--on-pane")
                        .await?;
                    PaneTrigger {
                        pane,
                        on: existing_pt
                            .map(|p| p.on)
                            .unwrap_or(PaneTriggerEvent::Finished),
                    }
                }
                (None, Some(existing_pt)) => existing_pt,
                (None, None) => {
                    return Err(DaemonError::configuration(
                        "--on-pane <PANE_ID|this> is required when adding a pane trigger",
                    ));
                }
            };
            if let Some(event) = req.on_pane_event.as_deref() {
                pt.on = match event {
                    "finished" => PaneTriggerEvent::Finished,
                    "failed" => PaneTriggerEvent::Failed,
                    "approval" => PaneTriggerEvent::Approval,
                    other => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --on-pane-event `{other}` (expected finished, failed, approval)"
                        )));
                    }
                };
            }
            fm.pane_trigger = Some(pt);
        }

        if req.clear_after_job {
            fm.job_trigger = None;
        } else if req.after_job.is_some() || req.after_job_event.is_some() {
            let mut jt = match (req.after_job.as_deref(), fm.job_trigger.clone()) {
                (Some(job_ref), existing_jt) => JobChainTrigger {
                    job: job_ref.trim().to_owned(),
                    on: existing_jt
                        .map(|j| j.on)
                        .unwrap_or(JobChainEvent::Completed),
                },
                (None, Some(existing_jt)) => existing_jt,
                (None, None) => {
                    return Err(DaemonError::configuration(
                        "--after-job <JOB> is required when adding a job chain trigger",
                    ));
                }
            };
            if let Some(event) = req.after_job_event.as_deref() {
                jt.on = match event {
                    "completed" => JobChainEvent::Completed,
                    "failed" => JobChainEvent::Failed,
                    "any" => JobChainEvent::Any,
                    other => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --after-job-event `{other}` (expected completed, failed, any)"
                        )));
                    }
                };
            }
            fm.job_trigger = Some(jt);
        }

        if req.clear_webhook {
            fm.webhook = None;
        } else if req.webhook || req.webhook_url_only.is_some() || req.webhook_verify.is_some() {
            let mut hook = fm.webhook.clone().unwrap_or_default();
            if let Some(url_only) = req.webhook_url_only {
                hook.url_only = url_only;
            }
            if let Some(verify) = &req.webhook_verify {
                hook.verify = Some(verify.clone());
            }
            fm.webhook = Some(hook);
        }

        if req.clear_gate {
            fm.gate = None;
        } else if req.gate_command.is_some()
            || req.gate_when.is_some()
            || req.gate_cwd.is_some()
            || req.gate_timeout.is_some()
        {
            let mut gate = match (req.gate_command.as_deref(), fm.gate.clone()) {
                (Some(command), Some(mut existing_gate)) => {
                    existing_gate.command = command.to_owned();
                    existing_gate
                }
                (Some(command), None) => GateConfig {
                    command: command.to_owned(),
                    when: GateWhen::Exit0,
                    cwd: None,
                    timeout: None,
                },
                (None, Some(existing_gate)) => existing_gate,
                (None, None) => {
                    return Err(DaemonError::configuration(
                        "--gate <CMD> is required when adding a shell gate",
                    ));
                }
            };
            if let Some(when) = req.gate_when.as_deref() {
                gate.when = match when {
                    "exit0" => GateWhen::Exit0,
                    "changed" => GateWhen::Changed,
                    "output" => GateWhen::Output,
                    "new" => GateWhen::New,
                    other => {
                        return Err(DaemonError::configuration(format!(
                            "invalid --gate-when `{other}` (expected exit0, changed, output, new)"
                        )));
                    }
                };
            }
            if let Some(cwd) = &req.gate_cwd {
                gate.cwd = Some(cwd.to_string_lossy().into_owned());
            }
            if let Some(timeout) = &req.gate_timeout {
                gate.timeout = Some(timeout.clone());
            }
            fm.gate = Some(gate);
        }

        if let Some(target) = req.target.as_deref() {
            fm.target = match target {
                "open" => JobTargetKind::Open,
                "pane" => JobTargetKind::Pane,
                "command" => JobTargetKind::Command,
                other => {
                    return Err(DaemonError::configuration(format!(
                        "invalid --target `{other}` (expected open, pane, command)"
                    )));
                }
            };
        }
        if let Some(agent) = &req.agent {
            fm.agent = Some(agent.clone());
        }
        if let Some(cwd) = &req.cwd {
            fm.cwd = Some(cwd.to_string_lossy().into_owned());
        }
        if req.clear_workspace {
            fm.workspace = None;
        } else if let Some(workspace) = &req.workspace {
            fm.workspace = Some(workspace.clone());
        }
        if let Some(model) = &req.model {
            fm.model = Some(model.clone());
        }
        if let Some(mode) = &req.mode {
            fm.mode = Some(mode.clone());
        }
        if let Some(effort) = &req.effort {
            fm.effort = Some(effort.clone());
        }
        if req.clear_options {
            fm.options.clear();
        }
        for (k, v) in &req.options {
            fm.options.insert(k.clone(), v.clone());
        }
        if req.clear_notifications {
            fm.notifications = None;
        } else if let Some(notifications) = req.notifications {
            fm.notifications = Some(notifications);
        } else if req.target.is_some() && fm.target != JobTargetKind::Open {
            fm.notifications = None;
        }
        if let Some(isolation) = req.isolation.as_deref() {
            fm.isolation = match isolation {
                "none" => IsolationKind::None,
                "worktree" => IsolationKind::Worktree,
                other => {
                    return Err(DaemonError::configuration(format!(
                        "invalid --isolation `{other}` (expected none or worktree)"
                    )));
                }
            };
        }
        if let Some(base) = &req.base {
            fm.base = Some(base.clone());
        }
        if let Some(raw_pane) = req.pane.as_deref() {
            fm.pane = Some(
                self.resolve_pane_arg(raw_pane, peer_pid, req.terminal_pane_id, "--pane")
                    .await?,
            );
        }
        if let Some(command) = &req.command {
            fm.command = Some(command.clone());
        }

        if let Some(overlap) = req.overlap.as_deref() {
            fm.overlap = match overlap {
                "skip" => OverlapPolicy::Skip,
                "queue" => OverlapPolicy::Queue,
                "parallel" => OverlapPolicy::Parallel,
                other => {
                    return Err(DaemonError::configuration(format!(
                        "invalid --overlap `{other}` (expected skip, queue, parallel)"
                    )));
                }
            };
        }
        if req.clear_daily_limit {
            fm.daily_limit = None;
        } else if let Some(limit) = req.daily_limit {
            fm.daily_limit = Some(limit);
        }
        if req.clear_max_runs {
            fm.max_runs = None;
        } else if let Some(max_runs) = req.max_runs {
            fm.max_runs = Some(max_runs);
        }
        if req.clear_expires_at {
            fm.expires_at = None;
        } else if let Some(raw) = req.expires_at.as_deref() {
            fm.expires_at = Some(schedule::resolve_once_input(raw, now)?);
        }
        if let Some(new_body) = &req.body {
            body = new_body.clone();
        }

        Ok((fm, body))
    }

    async fn resolve_pane_arg(
        &self,
        raw: &str,
        peer_pid: Option<u32>,
        terminal_pane_id: Option<PaneId>,
        flag: &str,
    ) -> DaemonResult<PaneId> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("this") || trimmed.eq_ignore_ascii_case("self") {
            return self
                .agents
                .resolve_caller_pane_for_cli(peer_pid, terminal_pane_id)
                .await
                .ok_or_else(|| {
                    DaemonError::configuration(format!(
                        "{flag} {trimmed} requires running inside a Stoa Pane"
                    ))
                });
        }
        trimmed.parse::<PaneId>().map_err(|error| {
            DaemonError::configuration(format!("invalid Pane ID `{trimmed}` for {flag}: {error}"))
        })
    }
}

fn gate_when_label(when: GateWhen) -> &'static str {
    match when {
        GateWhen::Exit0 => "exit0",
        GateWhen::Changed => "changed",
        GateWhen::Output => "output",
        GateWhen::New => "new",
    }
}

fn overlap_label(overlap: OverlapPolicy) -> &'static str {
    match overlap {
        OverlapPolicy::Skip => "skip",
        OverlapPolicy::Queue => "queue",
        OverlapPolicy::Parallel => "parallel",
    }
}

fn host_job_run_from_local(run: LocalJobRunRecord) -> HostJobRun {
    HostJobRun {
        id: run.id,
        job_id: run.job_id,
        run_number: u64::try_from(run.run_number.max(0)).unwrap_or(0),
        trigger_kind: run.trigger_kind,
        trigger_detail: run.trigger_detail,
        target_kind: run.target_kind,
        state: run.state,
        pane_id: run.pane_id,
        workspace_id: run.workspace_id,
        tab_id: run.tab_id,
        cwd: run.cwd,
        worktree_path: run.worktree_path,
        exit_code: run.exit_code,
        summary: run.summary,
        summary_localized: run.summary_localized,
        error: run.error,
        error_localized: run.error_localized,
        started_at: run.started_at,
        finished_at: run.finished_at,
    }
}

fn register_watches(
    watched: &mut HashSet<PathBuf>,
    targets: HashSet<PathBuf>,
    mut watch: impl FnMut(&Path) -> notify::Result<()>,
) {
    for path in targets {
        if watched.contains(&path) {
            continue;
        }
        match watch(&path) {
            Ok(()) => {
                watched.insert(path);
            }
            Err(error) => {
                tracing::warn!(target: "stoa_local::process", %error, path = %path.display(), "failed to watch job file path")
            }
        }
    }
}

fn map_notify_kind(kind: &EventKind) -> Option<FileEventKind> {
    match kind {
        EventKind::Create(_) => Some(FileEventKind::Create),
        EventKind::Modify(_) => Some(FileEventKind::Modify),
        EventKind::Remove(_) => Some(FileEventKind::Delete),
        _ => None,
    }
}

fn file_trigger_matches(ft: &FileTrigger, path: &Path) -> bool {
    let root = Path::new(&ft.path);
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    if let Some(pattern) = ft.glob.as_deref() {
        let Ok(glob) = glob::Pattern::new(pattern) else {
            return false;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        glob.matches(&rel_str)
    } else {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_watches_retry_on_the_next_scan() {
        let targets = HashSet::from([PathBuf::from("project")]);
        let mut watched = HashSet::new();
        register_watches(&mut watched, targets.clone(), |_| {
            Err(notify::Error::path_not_found())
        });
        assert!(watched.is_empty());
        register_watches(&mut watched, targets.clone(), |_| Ok(()));
        assert_eq!(watched, targets);
        register_watches(&mut watched, targets, |_| panic!("duplicate watch"));
    }

    async fn wait_with_notify<F, Fut>(notify: &Notify, timeout: Duration, label: &str, mut ready: F)
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        tokio::time::timeout(timeout, async {
            loop {
                let notified = notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if ready().await {
                    return;
                }
                notified.await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {label}"));
    }

    #[tokio::test]
    async fn end_to_end_command_job_gate_webhook_chain_and_max_runs() {
        let root = std::env::temp_dir().join(format!("stoa-jobs-svc-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        let marker = root.join("ran.txt");
        let chain_marker = root.join("chained.txt");

        let pool = crate::db::test_pool().await;
        let daemon_id = DaemonId::new();
        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let service = JobService::new_for_test(
            config_dir,
            state_dir,
            "https://stoa.example".parse().unwrap(),
            daemon_id,
            pool.clone(),
            agents,
        );

        // 1. Create a webhook + command job with maxRuns: 1.
        let created = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Deploy Hook".into()),
                    webhook: true,
                    target: Some("command".into()),
                    command: Some(format!(
                        "echo \"$STOA_JOB_NAME:$STOA_JOB_TRIGGER\" > \"{}\"",
                        marker.display()
                    )),
                    cwd: Some(root.clone()),
                    max_runs: Some(1),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(created.job.name, "Deploy Hook");
        let hook = created.webhook.expect("webhook generated");
        assert!(
            hook.url
                .starts_with(&format!("https://stoa.example/api/hooks/{daemon_id}/"))
        );

        // 2. Create a downstream chained job triggered when Deploy Hook completes.
        service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("After Deploy".into()),
                    after_job: Some("Deploy Hook".into()),
                    after_job_event: Some("completed".into()),
                    target: Some("command".into()),
                    command: Some(format!("echo chained > \"{}\"", chain_marker.display())),
                    cwd: Some(root.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        // 3. Unauthorized webhook -> 401.
        let (status, _) = service
            .handle_webhook(
                &hook.hook_id,
                "POST",
                BTreeMap::new(),
                &BASE64.encode(b"{}"),
                &hook.url,
            )
            .await;
        assert_eq!(status, 401);

        // 4. Authorized webhook -> 202, executes command, triggers downstream job, auto-disables after maxRuns: 1.
        let (status, body) = service
            .handle_webhook(
                &hook.hook_id,
                "POST",
                BTreeMap::from([("x-stoa-secret".into(), hook.secret.clone())]),
                &BASE64.encode(br#"{"release":"v1"}"#),
                &hook.url,
            )
            .await;
        assert_eq!(status, 202, "{body}");
        assert_eq!(body["accepted"], true);

        // Wait for both spawned command runs to finish without polling sleeps.
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(10),
            "command and chained jobs",
            || async {
                marker.exists()
                    && chain_marker.exists()
                    && service.state.lock().await.active.is_empty()
            },
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&marker).unwrap().trim(),
            "Deploy Hook:webhook"
        );
        assert_eq!(
            std::fs::read_to_string(&chain_marker).unwrap().trim(),
            "chained"
        );

        // maxRuns: 1 auto-disabled the job, so another webhook returns 404.
        let show = service
            .cli_show(LocalJobShowRequest {
                name_or_id: "Deploy Hook".into(),
            })
            .await
            .unwrap();
        assert!(!show.job.enabled);
        assert!(
            show.job
                .last_run_at
                .as_deref()
                .is_some_and(|ts| ts.contains('T'))
        );
        let (status2, _) = service
            .handle_webhook(
                &hook.hook_id,
                "POST",
                BTreeMap::from([("x-stoa-secret".into(), hook.secret.clone())]),
                &BASE64.encode(b"{}"),
                &hook.url,
            )
            .await;
        assert_eq!(status2, 404);

        // In-place update preserves ID, path, run history, and webhook URL/secret.
        let updated = service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "Deploy Hook".into(),
                    enabled: Some(true),
                    clear_max_runs: true,
                    gate_command: Some("echo ok".into()),
                    gate_when: Some("exit0".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(updated.job.id, created.job.id);
        assert_eq!(updated.job.path, created.job.path);
        assert_eq!(updated.job.total_runs, 1);
        assert!(updated.job.enabled);
        assert!(updated.job.has_gate);
        let updated_hook = updated.webhook.expect("webhook preserved on update");
        assert_eq!(updated_hook.hook_id, hook.hook_id);
        assert_eq!(updated_hook.secret, hook.secret);

        // Race two already-authorized deliveries for one remaining slot. Keep the queue
        // paused so the assertions do not depend on when a command exits.
        let mut job = service
            .state
            .lock()
            .await
            .find_job("Deploy Hook")
            .unwrap()
            .clone();
        job.front_matter.overlap = OverlapPolicy::Parallel;
        job.front_matter.max_runs = Some(2);
        let drain = service
            .begin_upgrade_drain(Duration::from_secs(1))
            .await
            .unwrap();
        let trigger = || {
            service.enqueue_trigger(
                job.clone(),
                TriggerPayload {
                    kind: "webhook".into(),
                    ..Default::default()
                },
                true,
            )
        };
        let (a, b) = tokio::try_join!(trigger(), trigger()).unwrap();
        let mut numbers = [a.run_number, b.run_number];
        numbers.sort();
        assert_eq!(numbers, [2, 3]);
        assert_eq!([a, b].iter().filter(|run| run.state == "queued").count(), 1);
        assert_eq!(service.state.lock().await.queue.len(), 1);
        assert_eq!(
            store::count_non_skipped_runs(&pool, job.id).await.unwrap(),
            2
        );
        service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "Deploy Hook".into(),
                    command: Some("exit 1".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        std::fs::remove_file(&marker).unwrap();
        drop(drain);
        service.drain_queue().await;
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "queued command",
            || async { service.state.lock().await.active_count_for_job(job.id) == 0 },
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&marker).unwrap().trim(),
            "Deploy Hook:webhook"
        );

        // Enable/disable wraps summary under `job`.
        let disabled = service
            .cli_set_enabled(LocalJobSetEnabledRequest {
                name_or_id: "Deploy Hook".into(),
                enabled: false,
            })
            .await
            .unwrap();
        assert!(!disabled.job.enabled);

        // List & delete work cleanly.
        let list = service.cli_list().await.unwrap();
        assert_eq!(list.jobs.len(), 2);
        service
            .cli_delete(LocalJobDeleteRequest {
                name_or_id: "Deploy Hook".into(),
            })
            .await
            .unwrap();
        let list_after = service.cli_list().await.unwrap();
        assert_eq!(list_after.jobs.len(), 1);

        // An immediately due reminder survives both a CLI refresh and a failed reservation.
        let now = unix_now();
        let reminder = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Due".into()),
                    at: Some(format_local_rfc3339(now - 1)),
                    target: Some("command".into()),
                    command: Some("echo done".into()),
                    gate_command: Some("exit 1".into()),
                    cwd: Some(root.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let id = reminder.job.id;
        let job = service.state.lock().await.find_job("Due").unwrap().clone();
        let due = service.refresh_schedule(&job, now).await.unwrap().unwrap();
        assert!(due.should_fire);
        let admit = || {
            service.admit(
                job.clone(),
                TriggerPayload {
                    kind: "once".into(),
                    ..Default::default()
                },
                false,
                Some(due.next_state.clone()),
            )
        };
        sqlx::query("CREATE TRIGGER fail_run BEFORE INSERT ON job_runs BEGIN SELECT RAISE(ABORT, 'failed reservation'); END").execute(&pool).await.unwrap();
        assert!(admit().await.is_err());
        assert!(store::load_gate_state(&pool, id).await.unwrap().is_none());
        assert!(
            store::load_trigger_state(&pool, id)
                .await
                .unwrap()
                .is_none()
        );
        sqlx::query("DROP TRIGGER fail_run")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(admit().await.unwrap().state, "skipped");
        assert!(
            !service
                .refresh_schedule(&job, now)
                .await
                .unwrap()
                .unwrap()
                .should_fire
        );
        assert!(admit().await.is_err());
        assert_eq!(
            store::list_runs(&pool, Some(id), 10).await.unwrap().len(),
            1
        );

        // A disabled job misses its deadline intentionally, even inside the sleep catch-up window.
        let periodic = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Periodic".into()),
                    every: Some("1h".into()),
                    target: Some("command".into()),
                    command: Some("echo done".into()),
                    cwd: Some(root.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .job;
        for via_update in [false, true] {
            let toggle = |enabled| {
                service.cli_set_enabled(LocalJobSetEnabledRequest {
                    name_or_id: periodic.name.clone(),
                    enabled,
                })
            };
            toggle(false).await.unwrap();
            let mut state = store::load_trigger_state(&pool, periodic.id)
                .await
                .unwrap()
                .unwrap();
            state.next_fire_at = Some(unix_now() - 60);
            store::save_trigger_state(&pool, &state).await.unwrap();
            if via_update {
                service
                    .cli_update(
                        None,
                        LocalJobUpdateRequest {
                            name_or_id: periodic.name.clone(),
                            enabled: Some(true),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap();
            } else {
                toggle(true).await.unwrap();
            }
            let next = store::load_trigger_state(&pool, periodic.id)
                .await
                .unwrap()
                .unwrap();
            assert!(next.next_fire_at.unwrap() > unix_now());
            assert_eq!(next.last_fired_at, state.last_fired_at);
            assert!(
                store::list_runs(&pool, Some(periodic.id), 10)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }

        let missed = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Disabled once".into()),
                    enabled: Some(false),
                    at: Some(format_local_rfc3339(now - 1)),
                    target: Some("command".into()),
                    command: Some("echo done".into()),
                    cwd: Some(root.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .job;
        assert!(!missed.enabled);
        service
            .cli_set_enabled(LocalJobSetEnabledRequest {
                name_or_id: missed.name,
                enabled: true,
            })
            .await
            .unwrap();
        let once = service
            .state
            .lock()
            .await
            .find_job("Disabled once")
            .unwrap()
            .clone();
        assert!(
            !service
                .refresh_schedule(&once, unix_now())
                .await
                .unwrap()
                .unwrap()
                .should_fire
        );

        // The first gate cannot finish until another due job runs. Wake the
        // scheduler again while it waits and check that it only started once.
        #[cfg(unix)]
        {
            let create = async |name: &str, gate: Option<&str>, command: &str| {
                service
                    .cli_create(
                        None,
                        LocalJobCreateRequest {
                            name: Some(name.into()),
                            at: Some(format_local_rfc3339(unix_now() - 1)),
                            target: Some("command".into()),
                            command: Some(command.into()),
                            gate_command: gate.map(str::to_owned),
                            gate_timeout: gate.map(|_| "10s".into()),
                            cwd: Some(root.clone()),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap()
                    .job
            };
            let slow = create(
                "Slow",
                Some("echo gate >> checks; while ! test -f release; do sleep 0.05; done"),
                "echo slow",
            )
            .await;
            let scheduler = tokio::spawn(Arc::clone(&service).scheduler_loop());
            tokio::time::timeout(Duration::from_secs(5), async {
                while !root.join("checks").exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            create("Release", None, "touch release").await;
            wait_with_notify(
                &service.drain_notify,
                Duration::from_secs(5),
                "independent scheduled job",
                || async {
                    store::list_runs(&pool, Some(slow.id), 10)
                        .await
                        .unwrap()
                        .first()
                        .is_some_and(|run| run.state == "completed")
                },
            )
            .await;
            scheduler.abort();
            assert_eq!(
                std::fs::read_to_string(root.join("checks")).unwrap(),
                "gate\n"
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn target_open_and_target_pane_reminder_resume_without_session_intrusion() {
        use axum::{
            Json, Router,
            routing::{get, post},
        };
        use stoa_domain::{LayoutNode, Name, Pane, Tab, TabId, Workspace, WorkspaceId};
        use stoa_protocol::{
            DaemonLayoutResponse, DaemonRootAgentPaneOpenResponse, StoredAgentOpen,
        };

        let daemon_id = DaemonId::new();
        let ws_id = WorkspaceId::new();
        let tab_id = TabId::new();
        let anchor_pane = PaneId::new();

        let layout = DaemonLayoutResponse {
            workspaces: vec![Workspace {
                forked: false,
                id: ws_id,
                daemon_id,
                name: Name::new("Reviews").unwrap(),
                revision: stoa_domain::Revision::default(),
                tab_ids: vec![tab_id],
            }],
            tabs: vec![Tab {
                forked: false,
                id: tab_id,
                workspace_id: ws_id,
                name: Name::new("Main").unwrap(),
                revision: stoa_domain::Revision::default(),
                panes: BTreeMap::from([(
                    anchor_pane,
                    Pane::root_agent(anchor_pane, "codex", "saved-session-42".into()),
                )]),
                layout: LayoutNode::Leaf {
                    pane_id: anchor_pane,
                },
            }],
            identities: Vec::new(),
            pane_notifications: BTreeMap::new(),
        };
        let layout_clone = AgentManager::fixture_stored_layout(daemon_id, layout);
        let open_requests = Arc::new(Mutex::new(Vec::<StoredAgentOpen>::new()));
        let open_requests_route = Arc::clone(&open_requests);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/api/daemons/{daemon}/layout",
                get(move || {
                    let layout = layout_clone.clone();
                    async move { Json(layout) }
                }),
            )
            .route(
                "/api/daemons/{daemon}/agent-panes/open",
                post(move |Json(req): Json<StoredAgentOpen>| {
                    let recorded = Arc::clone(&open_requests_route);
                    async move {
                        let pane_id = req.pane_id;
                        let notifications = req.notifications.unwrap_or_default();
                        recorded.lock().await.push(req);
                        Json(DaemonRootAgentPaneOpenResponse {
                            daemon_id,
                            workspace_id: ws_id,
                            tab_id: stoa_domain::TabId::new(),
                            pane_id,
                            notifications,
                        })
                    }
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let root = PathBuf::from("/tmp").join(format!("stoa-jobs-open-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let opened_args = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let opened_args_fx = Arc::clone(&opened_args);
        let sent_texts = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sent_texts_fx = Arc::clone(&sent_texts);
        let sent_notify = Arc::new(Notify::new());
        let sent_notify_fx = Arc::clone(&sent_notify);

        let fixture = crate::agent_fixture::ProviderFixture::fixture_handler(
            move |method, args| match method {
                "setEnvironment" => Value::Null,
                "open" => {
                    opened_args_fx.lock().unwrap().push(args[0].clone());
                    let sid = args[0]["persistence"]["sessionId"]
                        .as_str()
                        .or_else(|| args[0]["persistence"]["handle"].as_str())
                        .unwrap_or("fresh-thread-1")
                        .to_owned();
                    json!({
                        "sessionId": sid,
                        "sequence": 0,
                        "lifecycle": "idle",
                        "timeline": {"epoch": "ep1", "rows": []},
                        "pendingPermissions": [],
                        "subagents": [],
                        "agent": {"model": "gpt-5.4"}
                    })
                }
                "snapshot" => json!({
                    "sessionId": "fresh-thread-1",
                    "sequence": 0,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "ep1", "rows": []},
                    "pendingPermissions": [],
                    "subagents": []
                }),
                "send" => {
                    if let Some(text) = args[1]["text"].as_str() {
                        sent_texts_fx.lock().unwrap().push(text.to_owned());
                        sent_notify_fx.notify_waiters();
                    }
                    json!({"accepted": true})
                }
                other => panic!("unexpected fixture method {other}"),
            },
        );
        let host = crate::agent_host::serve_fixture(&state_dir, fixture);
        let pool = crate::db::test_pool().await;
        let agents = AgentManager::new(
            crate::api::ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        agents.set_fixture_host_key();
        let service = JobService::new_for_test(
            config_dir,
            state_dir.clone(),
            "https://stoa.example".parse().unwrap(),
            daemon_id,
            pool.clone(),
            Arc::clone(&agents),
        );

        // 1. Target::Open opens a normal Root Agent Pane in existing Workspace "Reviews" with no systemPrompt.
        service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("PR Summary".into()),
                    target: Some("open".into()),
                    agent: Some("codex".into()),
                    cwd: Some(root.clone()),
                    workspace: Some("Reviews".into()),
                    model: Some("gpt-5.4".into()),
                    body: Some("Summarize open PRs.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let run1 = service
            .cli_run(LocalJobRunRequest {
                name_or_id: "PR Summary".into(),
                skip_gate: false,
            })
            .await
            .unwrap();
        // Wait for pane open & send to happen.
        wait_with_notify(
            &sent_notify,
            Duration::from_secs(5),
            "first pane job send",
            || async { !sent_texts.lock().unwrap().is_empty() },
        )
        .await;
        assert_eq!(
            sent_texts.lock().unwrap().as_slice(),
            ["Summarize open PRs."]
        );
        let first_open_arg = opened_args.lock().unwrap()[0].clone();
        assert!(first_open_arg["config"].get("systemPrompt").is_none());
        assert_eq!(first_open_arg["config"]["model"], "gpt-5.4");
        assert_eq!(
            open_requests.lock().await[0].placement,
            stoa_protocol::DaemonAgentPanePlacement::NewTab {
                workspace_id: ws_id
            }
        );

        // 2. Target::Pane reminder when anchor Pane is closed resumes its saved native session.
        let reminder = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Follow Up".into()),
                    target: Some("pane".into()),
                    pane: Some(anchor_pane.to_string()),
                    overlap: Some("queue".into()),
                    body: Some("Check deployment health.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        // A queued prompt must reach neither the detached Pane nor its replacement.
        let blocker = Uuid::now_v7();
        service.state.lock().await.active.insert(
            blocker,
            ActiveRun {
                job_id: reminder.job.id,
                pane_id: None,
                target_kind: JobTargetKind::Pane,
            },
        );
        let queued = service
            .cli_run(LocalJobRunRequest {
                name_or_id: "Follow Up".into(),
                skip_gate: false,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(queued.state, "queued");
        let retarget = async |pane: PaneId| {
            service
                .cli_update(
                    None,
                    LocalJobUpdateRequest {
                        name_or_id: "Follow Up".into(),
                        pane: Some(pane.to_string()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
        };
        let busy = PaneId::new();
        agents
            .test_insert_runtime(busy, "codex", "busy-session", true)
            .await;
        retarget(busy).await;
        service.state.lock().await.active.remove(&blocker);
        service.drain_queue().await;
        let runs = store::list_runs(&pool, Some(reminder.job.id), 1)
            .await
            .unwrap();
        assert_eq!(runs[0].id, queued.id);
        assert_eq!(runs[0].state, "failed");
        assert_eq!(
            runs[0].error_localized.as_ref().unwrap().key,
            "daemon.jobs.run.targetPaneChanged"
        );
        assert_eq!(sent_texts.lock().unwrap().len(), 1);
        // A run already waiting on a recovering Pane must also stop, without
        // waiting for another Agent event or opening the previous session.
        let waiting = service
            .cli_run(LocalJobRunRequest {
                name_or_id: "Follow Up".into(),
                skip_gate: false,
            })
            .await
            .unwrap()
            .run;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let runs = store::list_runs(&pool, Some(reminder.job.id), 1)
                    .await
                    .unwrap();
                if runs[0].state == "waiting_pane" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        retarget(anchor_pane).await;
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(3),
            "detached waiter",
            || async { !service.state.lock().await.active.contains_key(&waiting.id) },
        )
        .await;
        let runs = store::list_runs(&pool, Some(reminder.job.id), 1)
            .await
            .unwrap();
        assert_eq!(runs[0].id, waiting.id);
        assert_eq!(runs[0].state, "failed");
        assert_eq!(
            runs[0].error_localized.as_ref().unwrap().key,
            "daemon.jobs.run.targetPaneChanged"
        );
        assert_eq!(sent_texts.lock().unwrap().len(), 1);

        // A manual target change cannot be published halfway through delivery.
        let delivery = service.lock_delivery(reminder.job.id).await;
        let current = service
            .state
            .lock()
            .await
            .find_job("Follow Up")
            .unwrap()
            .clone();
        let unavailable = PaneId::new();
        let mut edited = current.front_matter.clone();
        edited.pane = Some(unavailable);
        current
            .replace(&render_job_markdown(&edited, &current.body).unwrap())
            .unwrap();
        let reload = service.try_reload_from_disk();
        tokio::pin!(reload);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut reload)
                .await
                .is_err()
        );
        drop(delivery);
        reload.await.unwrap();
        assert!(service.state.lock().await.rejection(&current).is_some());

        // A live runtime without a connected host refuses send. Even with a
        // saved session this must not move subsequent runs to a fresh Tab.
        agents
            .test_insert_runtime(unavailable, "codex", "offline", false)
            .await;
        service
            .capture_pane_anchor(reminder.job.id, unavailable, unix_now())
            .await
            .unwrap();
        let refused = service
            .cli_run(LocalJobRunRequest {
                name_or_id: "Follow Up".into(),
                skip_gate: false,
            })
            .await
            .unwrap()
            .run;
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "refused send",
            || async { !service.state.lock().await.active.contains_key(&refused.id) },
        )
        .await;
        let runs = store::list_runs(&pool, Some(reminder.job.id), 1)
            .await
            .unwrap();
        assert_eq!(runs[0].state, "failed");
        assert_eq!(runs[0].pane_id, Some(unavailable));
        assert_eq!(opened_args.lock().unwrap().len(), 1);
        retarget(anchor_pane).await;

        // Seed saved anchor metadata (as captured while the Pane was live) while pane is closed.
        store::save_pane_anchor(
            &pool,
            reminder.job.id,
            anchor_pane,
            &LocalJobPaneAnchor {
                pane_id: anchor_pane,
                workspace_id: Some(ws_id),
                provider: Some("codex".into()),
                provider_session_id: Some("saved-session-42".into()),
                cwd: Some(root.to_string_lossy().into_owned()),
            },
            unix_now(),
        )
        .await
        .unwrap();

        // The configured Pane was resumed into another one, which the anchor follows.
        let resumed = PaneId::new();
        sqlx::query("UPDATE job_pane_anchors SET pane_id = ? WHERE job_id = ?")
            .bind(resumed.to_string())
            .bind(reminder.job.id.to_string())
            .execute(&pool)
            .await
            .unwrap();
        let saved = store::load_pane_anchor(&pool, reminder.job.id, Some(anchor_pane))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.pane_id, resumed);
        assert_eq!(
            saved.provider_session_id.as_deref(),
            Some("saved-session-42")
        );
        assert_eq!(saved.workspace_id, Some(ws_id));

        let _run2 = service
            .cli_run(LocalJobRunRequest {
                name_or_id: "Follow Up".into(),
                skip_gate: false,
            })
            .await
            .unwrap();
        wait_with_notify(
            &sent_notify,
            Duration::from_secs(5),
            "second pane job send",
            || async { sent_texts.lock().unwrap().len() >= 2 },
        )
        .await;
        assert_eq!(sent_texts.lock().unwrap()[1], "Check deployment health.");
        assert!(
            opened_args.lock().unwrap()[1]["persistence"]
                .to_string()
                .contains("saved-session-42"),
            "expected resume persistence payload, got {}",
            opened_args.lock().unwrap()[1]
        );
        assert_eq!(run1.run.job_name, "PR Summary");

        // The resumed Pane, not the detached original, owns later session changes.
        let live = open_requests.lock().await[1].pane_id;
        // The send fixture observes the prompt before the runner records the new Pane.
        drop(service.lock_delivery(reminder.job.id).await);
        agents
            .test_insert_runtime(live, "codex", "replacement-session", false)
            .await;
        agents
            .test_insert_runtime(anchor_pane, "codex", "detached-session", false)
            .await;
        service
            .refresh_anchors(&HashSet::from([live, anchor_pane]))
            .await
            .unwrap();
        service
            .refresh_anchor(reminder.job.id, anchor_pane, anchor_pane)
            .await
            .unwrap();
        let anchor = store::load_pane_anchor(&pool, reminder.job.id, Some(anchor_pane))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(anchor.pane_id, live);
        assert_eq!(
            anchor.provider_session_id.as_deref(),
            Some("replacement-session")
        );
        assert_eq!(anchor.workspace_id, Some(ws_id));

        // A closed target's session may already be open in another Pane. Its
        // refusal must not trigger a second attempt in a new session.
        let closed = PaneId::new();
        let other = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Reopened".into()),
                    target: Some("pane".into()),
                    pane: Some(closed.to_string()),
                    body: Some("Do not redirect".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .job;
        store::save_pane_anchor(
            &pool,
            other.id,
            closed,
            &LocalJobPaneAnchor {
                pane_id: closed,
                provider_session_id: Some("detached-session".into()),
                cwd: Some(root.to_string_lossy().into_owned()),
                ..anchor
            },
            unix_now(),
        )
        .await
        .unwrap();
        let refused = service
            .cli_run(LocalJobRunRequest {
                name_or_id: other.name,
                skip_gate: false,
            })
            .await
            .unwrap()
            .run;
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "refused resume",
            || async { !service.state.lock().await.active.contains_key(&refused.id) },
        )
        .await;
        let runs = store::list_runs(&pool, Some(other.id), 1).await.unwrap();
        assert_eq!(runs[0].state, "failed");
        assert_eq!(opened_args.lock().unwrap().len(), 2);
        assert_eq!(sent_texts.lock().unwrap().len(), 2);

        // 3. Updating an `open` job's `notifications` can clear it explicitly or when switching
        //    target away from `open`, while explicitly combining a non-open target with
        //    `--notifications` fails validation.
        service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "PR Summary".into(),
                    notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let shown = service
            .cli_show(LocalJobShowRequest {
                name_or_id: "PR Summary".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            shown.front_matter.get("notifications"),
            Some(&json!("questions"))
        );

        service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "PR Summary".into(),
                    clear_notifications: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let shown = service
            .cli_show(LocalJobShowRequest {
                name_or_id: "PR Summary".into(),
            })
            .await
            .unwrap();
        assert!(shown.front_matter.get("notifications").is_none());

        service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "PR Summary".into(),
                    notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert!(
            service
                .cli_update(
                    None,
                    LocalJobUpdateRequest {
                        name_or_id: "PR Summary".into(),
                        target: Some("command".into()),
                        command: Some("echo hi".into()),
                        notifications: Some(stoa_protocol::AgentNotificationMode::Questions),
                        ..Default::default()
                    },
                )
                .await
                .is_err()
        );
        service
            .cli_update(
                None,
                LocalJobUpdateRequest {
                    name_or_id: "PR Summary".into(),
                    target: Some("command".into()),
                    command: Some("echo hi".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let shown = service
            .cli_show(LocalJobShowRequest {
                name_or_id: "PR Summary".into(),
            })
            .await
            .unwrap();
        assert!(shown.front_matter.get("notifications").is_none());
        assert_eq!(shown.front_matter.get("target"), Some(&json!("command")));

        host.abort();
        server.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn host_jobs_rpc_lists_inspects_toggles_runs_and_omits_webhook_secrets() {
        let root = std::env::temp_dir().join(format!("stoa-jobs-ui-rpc-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(config_dir.join("jobs")).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        // Seed one invalid markdown file to verify invalid reporting.
        std::fs::write(config_dir.join("jobs/broken.md"), "not front matter").unwrap();

        let pool = crate::db::test_pool().await;
        let daemon_id = DaemonId::new();
        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let service = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool,
            agents,
        );
        let mut changes = service.subscribe_changes();

        let created = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Webhook Sync".into()),
                    every: Some("15m".into()),
                    webhook: true,
                    target: Some("command".into()),
                    command: Some("printf 'sync-ok\n'".into()),
                    cwd: Some(root.clone()),
                    body: Some("Check sync status.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let hook = created.webhook.expect("webhook created");
        assert!(!hook.secret.is_empty());

        // List returns the valid job + invalid file.
        let list = service
            .handle_host_jobs(HostJobsAction::List)
            .await
            .unwrap();
        let HostJobsResponse::List {
            jobs,
            invalid,
            jobs_dir,
        } = list
        else {
            panic!("expected List response");
        };
        assert!(jobs_dir.ends_with("jobs"));
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, created.job.id);
        assert_eq!(invalid.len(), 1);
        assert!(invalid[0].path.ends_with("broken.md"));
        // Why the file is invalid reads in the language of whoever asks.
        for language in stoa_text::Language::ALL {
            let Ok(HostJobsResponse::List { invalid, .. }) =
                stoa_text::scope(language, service.handle_host_jobs(HostJobsAction::List)).await
            else {
                panic!("expected List response");
            };
            assert_eq!(
                invalid[0].error,
                stoa_text::text_in(language, "daemon.jobs.definition.frontMatterMissing", &[])
            );
        }

        // Summary reflects total=1, enabled=1, invalid=1.
        let summary = service.host_jobs_summary().await.unwrap();
        assert_eq!(
            summary,
            HostJobsSummary {
                total: 1,
                enabled: 1,
                running: 0,
                failed: 0,
                invalid: 1,
            }
        );

        // Show returns detail + webhook_auth label, and serializing it NEVER leaks hook_id/secret.
        let show = service
            .handle_host_jobs(HostJobsAction::Show {
                job_id: created.job.id,
            })
            .await
            .unwrap();
        let encoded = serde_json::to_string(&show).unwrap();
        assert!(!encoded.contains(&hook.secret), "secret leaked in show");
        assert!(!encoded.contains(&hook.hook_id), "hook_id leaked in show");
        let HostJobsResponse::Show { detail } = show else {
            panic!("expected Show response");
        };
        assert_eq!(detail.webhook_auth.as_deref(), Some("secret/hmac"));
        assert_eq!(detail.body, "Check sync status.");

        // SetEnabled disables and re-enables with next_run_at restored.
        let disabled = service
            .handle_host_jobs(HostJobsAction::SetEnabled {
                job_id: created.job.id,
                enabled: false,
            })
            .await
            .unwrap();
        assert!(matches!(
            disabled,
            HostJobsResponse::SetEnabled { job } if !job.enabled && job.next_run_at.is_none()
        ));
        let enabled = service
            .handle_host_jobs(HostJobsAction::SetEnabled {
                job_id: created.job.id,
                enabled: true,
            })
            .await
            .unwrap();
        assert!(matches!(
            enabled,
            HostJobsResponse::SetEnabled { job } if job.enabled && job.next_run_at.is_some()
        ));

        // Run executes the command job and bumps the change watch.
        let _ = *changes.borrow_and_update();
        let ran = service
            .handle_host_jobs(HostJobsAction::Run {
                job_id: created.job.id,
                skip_gate: false,
            })
            .await
            .unwrap();
        assert!(matches!(ran, HostJobsResponse::Run { .. }));
        assert!(changes.has_changed().unwrap_or(true));

        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "command job run completion",
            || async {
                let HostJobsResponse::Show { detail } = service
                    .handle_host_jobs(HostJobsAction::Show {
                        job_id: created.job.id,
                    })
                    .await
                    .unwrap()
                else {
                    unreachable!()
                };
                detail
                    .recent_runs
                    .first()
                    .is_some_and(|run| run.state == "completed")
            },
        )
        .await;
        let HostJobsResponse::Show { detail } = service
            .handle_host_jobs(HostJobsAction::Show {
                job_id: created.job.id,
            })
            .await
            .unwrap()
        else {
            unreachable!()
        };
        assert_eq!(detail.recent_runs[0].summary.as_deref(), Some("sync-ok"));

        // Delete removes the job file and records, bumps the change watch, and rejects repeats.
        let _ = *changes.borrow_and_update();
        let deleted = service
            .handle_host_jobs(HostJobsAction::Delete {
                job_id: created.job.id,
            })
            .await
            .unwrap();
        assert_eq!(
            deleted,
            HostJobsResponse::Delete {
                job_id: created.job.id
            }
        );
        assert!(changes.has_changed().unwrap_or(true));
        assert!(!created.job.path.exists());
        assert_eq!(
            service.host_jobs_summary().await.unwrap(),
            HostJobsSummary {
                total: 0,
                enabled: 0,
                running: 0,
                failed: 0,
                invalid: 1,
            }
        );
        let HostJobsResponse::List { jobs, .. } = service
            .handle_host_jobs(HostJobsAction::List)
            .await
            .unwrap()
        else {
            panic!("expected List response");
        };
        assert!(jobs.is_empty());
        let missing = stoa_text::scope(
            stoa_text::Language::Ko,
            service.handle_host_jobs(HostJobsAction::Delete {
                job_id: created.job.id,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(
            stoa_text::sync_scope(stoa_text::Language::Ko, || missing.user_message()),
            "작업을 찾을 수 없습니다."
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn startup_recovery_reattaches_dispatched_pane_run_and_chains_downstream_job() {
        let root = std::env::temp_dir().join(format!("stoa-jobs-resume-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(config_dir.join("jobs")).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let pool = crate::db::test_pool().await;
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();

        let agents1 = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let service1 = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool.clone(),
            Arc::clone(&agents1),
        );

        let parent = service1
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("Worker Supervisor".into()),
                    target: Some("pane".into()),
                    pane: Some(pane.to_string()),
                    body: Some("Check status.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let downstream = service1
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("After Supervisor".into()),
                    after_job: Some("Worker Supervisor".into()),
                    after_job_event: Some("completed".into()),
                    target: Some("command".into()),
                    command: Some("printf 'chained-ok\n'".into()),
                    cwd: Some(root.clone()),
                    body: Some("Run after parent.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        // Persist prior durable turn count = 1 on the Pane, and a dispatched run from Daemon #1.
        agents1
            .test_insert_runtime(pane, "codex", "thread-job-resume", false)
            .await;
        agents1
            .test_consume_event(
                pane,
                json!({
                    "sessionId": "thread-job-resume",
                    "epoch": "e1",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "completedTurns": 1,
                    "event": {"type": "turn_completed", "turnId": "turn-1"}
                }),
            )
            .await;

        let run_id = Uuid::now_v7();
        let now = unix_now();
        store::insert_run(
            &pool,
            &LocalJobRunRecord {
                id: run_id,
                job_id: parent.job.id,
                job_name: parent.job.name.clone(),
                run_number: 1,
                trigger_kind: "cron".into(),
                trigger_detail: None,
                target_kind: "pane".into(),
                state: "running".into(),
                pane_id: Some(pane),
                workspace_id: None,
                tab_id: None,
                cwd: Some(root.to_string_lossy().into_owned()),
                worktree_path: None,
                exit_code: None,
                summary: None,
                summary_localized: None,
                error: None,
                error_localized: None,
                started_at: format_local_rfc3339(now),
                finished_at: None,
            },
            now,
            None,
            0,
        )
        .await
        .unwrap();
        store::mark_run_dispatched(&pool, run_id, pane, None, None, None, 1)
            .await
            .unwrap();

        // Simulate Daemon #2 starting up with startup reconcile wait enabled.
        let agents2 = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        agents2.enable_startup_reconcile_wait(Duration::from_secs(5));
        let service2 = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool.clone(),
            Arc::clone(&agents2),
        );
        service2.reload_from_disk().await;
        assert_eq!(service2.recover_startup_runs().await.unwrap(), 1);
        assert_eq!(service2.host_jobs_summary().await.unwrap().running, 1);

        // Reconcile the Pane and recover a turn that finished during the Daemon restart window.
        agents2
            .test_insert_runtime(pane, "codex", "thread-job-resume", true)
            .await;
        agents2.test_mark_reconciled();
        agents2
            .test_install_snapshot(
                pane,
                json!({
                    "sessionId": "thread-job-resume",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e2", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "turnId": "turn-2",
                    "lastOutcome": {"type": "turn_completed", "turnId": "turn-2"},
                    "completedTurns": 2,
                    "replayedCompletedTurns": 1
                }),
            )
            .await;

        wait_with_notify(
            &service2.drain_notify,
            Duration::from_secs(5),
            "resumed pane job and downstream chain",
            || async {
                let parent_runs = store::list_runs(&pool, Some(parent.job.id), 10)
                    .await
                    .unwrap();
                let child_runs = store::list_runs(&pool, Some(downstream.job.id), 10)
                    .await
                    .unwrap();
                parent_runs.first().is_some_and(|r| r.state == "completed")
                    && child_runs.first().is_some_and(|r| r.state == "completed")
            },
        )
        .await;
        let child_runs = store::list_runs(&pool, Some(downstream.job.id), 10)
            .await
            .unwrap();
        assert_eq!(child_runs[0].summary.as_deref(), Some("chained-ok"));
        assert_eq!(service2.host_jobs_summary().await.unwrap().running, 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn pane_trigger_fires_on_restart_window_completion_and_ignores_already_idle_panes() {
        let root = std::env::temp_dir().join(format!("stoa-jobs-ptrig-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(config_dir.join("jobs")).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let pool = crate::db::test_pool().await;
        let daemon_id = DaemonId::new();
        let pane_missed = PaneId::new();
        let pane_idle = PaneId::new();

        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let service = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool.clone(),
            Arc::clone(&agents),
        );

        let job_missed = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("On Missed Finish".into()),
                    on_pane: Some(pane_missed.to_string()),
                    on_pane_event: Some("finished".into()),
                    target: Some("command".into()),
                    command: Some("printf 'missed-fired\n'".into()),
                    cwd: Some(root.clone()),
                    body: Some("Triggered on restart completion.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let job_idle = service
            .cli_create(
                None,
                LocalJobCreateRequest {
                    name: Some("On Idle Pane".into()),
                    on_pane: Some(pane_idle.to_string()),
                    on_pane_event: Some("finished".into()),
                    target: Some("command".into()),
                    command: Some("printf 'idle-fired\n'".into()),
                    cwd: Some(root.clone()),
                    body: Some("Triggered only when a turn actually finishes.".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        agents.job_events();

        // Pane A finished a turn while Daemon was restarting (`replayedCompletedTurns: 1`).
        agents
            .test_insert_runtime(pane_missed, "codex", "thread-m", true)
            .await;
        agents
            .test_install_snapshot(
                pane_missed,
                json!({
                    "sessionId": "thread-m",
                    "sequence": 2,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e1", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "turnId": "t-missed",
                    "lastOutcome": {"type": "turn_completed", "turnId": "t-missed"},
                    "completedTurns": 1,
                    "replayedCompletedTurns": 1
                }),
            )
            .await;

        // Pane B was already idle before Daemon restart (`replayedCompletedTurns: 0`).
        agents
            .test_insert_runtime(pane_idle, "codex", "thread-i", true)
            .await;
        agents
            .test_install_snapshot(
                pane_idle,
                json!({
                    "sessionId": "thread-i",
                    "sequence": 1,
                    "lifecycle": "idle",
                    "timeline": {"epoch": "e1", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": [],
                    "completedTurns": 0
                }),
            )
            .await;

        // Leave the consumer stopped until the missed completion has fallen out of
        // the general 512-message broadcast, as when admission waits for a gate.
        for runtime_sequence in 1..=520 {
            agents.emit_fixture_event(stoa_protocol::AgentDaemonMessage::AttentionCleared {
                pane_id: pane_idle,
                stream_epoch: Uuid::nil(),
                runtime_sequence,
            });
        }
        let event_task = tokio::spawn(Arc::clone(&service).agent_event_loop());
        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "missed paneTrigger job completion",
            || async {
                let runs = store::list_runs(&pool, Some(job_missed.job.id), 10)
                    .await
                    .unwrap();
                runs.first().is_some_and(|r| r.state == "completed")
            },
        )
        .await;
        let missed_runs = store::list_runs(&pool, Some(job_missed.job.id), 10)
            .await
            .unwrap();
        assert_eq!(missed_runs.len(), 1);
        assert_eq!(missed_runs[0].state, "completed");

        let idle_runs = store::list_runs(&pool, Some(job_idle.job.id), 10)
            .await
            .unwrap();
        assert!(
            idle_runs.is_empty(),
            "already-idle pane recovery must not falsely trigger paneTrigger"
        );

        // Now Pane B recovers as Running across restart, then finishes live -> must trigger.
        agents
            .test_insert_runtime(pane_idle, "codex", "thread-i", true)
            .await;
        agents
            .test_install_snapshot(
                pane_idle,
                json!({
                    "sessionId": "thread-i",
                    "sequence": 2,
                    "lifecycle": "running",
                    "timeline": {"epoch": "e2", "rows": []},
                    "pendingPermissions": [],
                    "subagents": [],
                    "activeTurns": ["t-live"],
                    "turnId": "t-live",
                    "completedTurns": 0
                }),
            )
            .await;
        wait_with_notify(
            &service.event_notify,
            Duration::from_secs(5),
            "pane running baseline",
            || async {
                service.state.lock().await.pane_states.get(&pane_idle)
                    == Some(&AgentTurnState::Running)
            },
        )
        .await;
        agents
            .test_consume_event(
                pane_idle,
                json!({
                    "sessionId": "thread-i",
                    "epoch": "e2",
                    "sequence": 3,
                    "lifecycle": "idle",
                    "activeTurns": [],
                    "completedTurns": 1,
                    "event": {"type": "turn_completed", "turnId": "t-live"}
                }),
            )
            .await;

        wait_with_notify(
            &service.drain_notify,
            Duration::from_secs(5),
            "paneTrigger after StatusSnapshot(Running) -> TurnState(Completed)",
            || async {
                let runs = store::list_runs(&pool, Some(job_idle.job.id), 10)
                    .await
                    .unwrap();
                runs.first().is_some_and(|r| r.state == "completed")
            },
        )
        .await;
        event_task.abort();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn upgrade_drain_waits_for_shell_runs_ignores_pane_runs_and_defers_on_timeout() {
        let root = std::env::temp_dir().join(format!("stoa-jobs-drain-{}", Uuid::now_v7()));
        let config_dir = root.join("config");
        let state_dir = root.join("state");
        std::fs::create_dir_all(config_dir.join("jobs")).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let pool = crate::db::test_pool().await;
        let daemon_id = DaemonId::new();
        let agents = AgentManager::new(
            crate::api::ServerApi::new("http://127.0.0.1:1".parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            pool.clone(),
            root.join("uploads"),
            state_dir.clone(),
        );
        let service = JobService::new_for_test(
            config_dir.clone(),
            state_dir.clone(),
            Url::parse("https://stoa.example").unwrap(),
            daemon_id,
            pool,
            agents,
        );
        // Pause Tokio's clock after SQLite pool initialization so drain timers run on virtual time.
        tokio::time::pause();

        // 1. An active Pane-targeted run does NOT block upgrade drain.
        let pane_run_id = Uuid::now_v7();
        {
            let mut state = service.state.lock().await;
            state.active.insert(
                pane_run_id,
                ActiveRun {
                    job_id: Uuid::now_v7(),
                    pane_id: Some(PaneId::new()),
                    target_kind: JobTargetKind::Pane,
                },
            );
        }
        let guard = service
            .begin_upgrade_drain(Duration::from_millis(50))
            .await
            .expect("pane run must not block upgrade drain");
        assert!(service.draining_for_upgrade.load(Ordering::Acquire));
        let gate = GateRunGuard::acquire(&service);
        tokio::pin!(gate);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut gate)
                .await
                .is_err()
        );
        drop(guard);
        drop(gate.await);
        assert!(!service.draining_for_upgrade.load(Ordering::Acquire));
        service.state.lock().await.active.remove(&pane_run_id);

        // 2. A short active Command run causes drain to wait until it finishes cleanly.
        let shell_run_id = Uuid::now_v7();
        {
            let mut state = service.state.lock().await;
            state.active.insert(
                shell_run_id,
                ActiveRun {
                    job_id: Uuid::now_v7(),
                    pane_id: None,
                    target_kind: JobTargetKind::Command,
                },
            );
        }
        let svc_bg = Arc::clone(&service);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            svc_bg.state.lock().await.active.remove(&shell_run_id);
            svc_bg.drain_notify.notify_waiters();
        });
        let started = tokio::time::Instant::now();
        let guard = service
            .begin_upgrade_drain(Duration::from_secs(2))
            .await
            .expect("drain should succeed once short shell job finishes");
        assert!(
            started.elapsed() >= Duration::from_millis(80)
                && started.elapsed() < Duration::from_millis(100),
            "expected virtual drain wait near 80ms, got {:?}",
            started.elapsed()
        );
        drop(guard);

        // 3. A busy shell gate that exceeds drain timeout defers upgrade and clears drain flag.
        let _gate = GateRunGuard::enter(&service);
        let err = service
            .begin_upgrade_drain(Duration::from_millis(40))
            .await
            .err()
            .expect("busy shell gate should defer upgrade");
        assert_eq!(err.key, "daemon.jobs.upgradeWaitsForShellWork");
        assert!(!service.draining_for_upgrade.load(Ordering::Acquire));

        let _ = std::fs::remove_dir_all(root);
    }
}
