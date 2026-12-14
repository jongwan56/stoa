-- baseline: the Daemon schema of Stoa 1.0.0, replacing the clean cutover's migrations 0001-0007
CREATE TABLE terminal_runtime_checkpoints (
    pane_id TEXT PRIMARY KEY,
    generation_id TEXT NOT NULL,
    output_sequence INTEGER NOT NULL CHECK (output_sequence >= 0),
    snapshot BLOB NOT NULL CHECK (length(snapshot) <= 1048576),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE agent_operation_receipts (
    pane_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected')),
    code TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    -- The kind of refusal a rejected command's receipt reports (`AgentCommandRefusal`,
    -- camelCase), so a replayed receipt carries it as the first one did. NULL for every other
    -- result.
    refusal TEXT,
    PRIMARY KEY (pane_id, operation_id)
);
CREATE INDEX agent_operation_receipts_created_idx
    ON agent_operation_receipts(pane_id, created_at);
CREATE INDEX agent_operation_receipts_retention_idx
    ON agent_operation_receipts(pane_id, updated_at DESC, operation_id DESC);

CREATE TABLE agent_runtime_preferences (
    pane_id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL DEFAULT '{}',
    last_outcome TEXT CHECK (last_outcome IN ('completed', 'failed', 'interrupted')),
    last_outcome_turn_id TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE agent_attachments (
    attachment_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE agent_attachment_owners (
    attachment_id TEXT NOT NULL REFERENCES agent_attachments(attachment_id) ON DELETE CASCADE,
    pane_id TEXT NOT NULL,
    PRIMARY KEY (attachment_id, pane_id)
);
CREATE INDEX agent_attachment_owner_pane_idx ON agent_attachment_owners(pane_id);

CREATE TABLE reconcile_guard (
    kind TEXT PRIMARY KEY CHECK (kind IN ('terminal', 'agent')),
    inventory_sequence INTEGER,
    accept_next INTEGER NOT NULL DEFAULT 0 CHECK (accept_next IN (0, 1))
);

CREATE TABLE reconcile_held (
    kind TEXT NOT NULL CHECK (kind IN ('terminal', 'agent')),
    pane_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('olderInventory', 'emptiedInventory')),
    held_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (kind, pane_id)
);

CREATE TABLE conversation_texts (
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('request', 'answer')),
    text TEXT NOT NULL,
    PRIMARY KEY (provider, session_id, item_id)
);

CREATE TABLE conversation_backfills (
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    PRIMARY KEY (provider, session_id)
);

CREATE TABLE cli_opened_panes (
    pane_id TEXT PRIMARY KEY,
    opener TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE job_trigger_state (
    job_id TEXT PRIMARY KEY,
    signature TEXT NOT NULL,
    last_fired_at INTEGER,
    next_fire_at INTEGER,
    updated_at INTEGER NOT NULL
);

CREATE TABLE job_gate_state (
    job_id TEXT PRIMARY KEY,
    last_hash TEXT,
    last_checked_at INTEGER,
    last_outcome TEXT,
    seen_lines_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE job_hooks (
    hook_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE job_runs (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    job_name TEXT NOT NULL,
    run_number INTEGER NOT NULL,
    trigger_kind TEXT NOT NULL,
    trigger_detail TEXT,
    target_kind TEXT NOT NULL,
    state TEXT NOT NULL,
    pane_id TEXT,
    workspace_id TEXT,
    tab_id TEXT,
    cwd TEXT NOT NULL,
    worktree_path TEXT,
    exit_code INTEGER,
    summary TEXT,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    depth INTEGER NOT NULL DEFAULT 0,
    dispatched INTEGER NOT NULL DEFAULT 0,
    before_completed_turns INTEGER,
    -- The Host sentence a run's error or summary (why it was skipped) is (`LocalizedText` as
    -- JSON), which each device shows in its own language. NULL for anyone else's words (the
    -- command's output, the operating system's) and for runs kept before it was recorded.
    error_localized TEXT,
    summary_localized TEXT
);
CREATE INDEX idx_job_runs_job_started ON job_runs(job_id, started_at DESC);
CREATE INDEX idx_job_runs_state ON job_runs(state);

CREATE TABLE job_pane_anchors (
    job_id TEXT PRIMARY KEY,
    pane_id TEXT NOT NULL,
    workspace_id TEXT,
    provider TEXT,
    provider_session_id TEXT,
    cwd TEXT,
    updated_at INTEGER NOT NULL,
    -- The Pane the job definition names; `pane_id` is the live Pane, which differs once that
    -- Pane was resumed into another.
    target_pane_id TEXT NOT NULL
);

CREATE TABLE conversation_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    bundle_id TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    pane_id TEXT,
    at_ms INTEGER NOT NULL,
    spoken INTEGER NOT NULL DEFAULT 0,
    conversation_id TEXT NOT NULL,
    -- The Host sentence an activity entry's text is (`AgentText` as JSON), which each of the
    -- person's devices shows in its own language. NULL for other entries and for those kept
    -- before it was recorded.
    text_text TEXT
);
CREATE INDEX conversation_entries_bundle ON conversation_entries(bundle_id, seq);
CREATE INDEX conversation_entries_conversation ON conversation_entries(conversation_id, seq);

CREATE TABLE conversation_current (
    bundle_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL
);

CREATE TABLE conversation_agents (
    conversation_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT,
    effort TEXT
);

CREATE TABLE preview_addresses (
    bundle_id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    address TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bundle_id, pane_id)
);

CREATE TABLE preview_cookies (
    bundle_id TEXT NOT NULL,
    port INTEGER NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    cookie_json TEXT NOT NULL,
    PRIMARY KEY (bundle_id, port, name, path)
);

CREATE TABLE e2e_devices (
    device_id TEXT PRIMARY KEY,
    encryption_key TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('pair', 'introduce'))
);
CREATE TRIGGER e2e_device_encryption_key_immutable
BEFORE UPDATE OF encryption_key ON e2e_devices
WHEN NEW.encryption_key IS NOT OLD.encryption_key
BEGIN
    SELECT RAISE(ABORT, 'device enrollment encryption key is immutable');
END;

CREATE TABLE e2e_invite_keys (
    invite_id TEXT PRIMARY KEY,
    confirm_key BLOB NOT NULL CHECK (length(confirm_key) = 32),
    expires_at TEXT NOT NULL
);

CREATE TABLE e2e_share_keys (
    key_share_id TEXT PRIMARY KEY,
    key BLOB NOT NULL CHECK (length(key) = 32)
);

CREATE TABLE e2e_share_key_ends (
    key_share_id TEXT PRIMARY KEY
);

CREATE TABLE e2e_notification_keys (
    installation_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    key BLOB NOT NULL,
    -- The language the Android installation's app reads, which its notices are written in.
    language TEXT NOT NULL
);
CREATE INDEX e2e_notification_keys_device ON e2e_notification_keys(device_id);

CREATE TABLE e2e_maintenance_reports (
    operation_id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL UNIQUE,
    progress TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- Run numbers already issued and runs admitted per job, so every new run number is strictly
-- greater than the last.
CREATE TABLE job_run_totals (
    job_id TEXT PRIMARY KEY,
    last_number INTEGER NOT NULL,
    admitted INTEGER NOT NULL
);

-- Recent start times to count from local midnight, even across timezone changes.
CREATE TABLE job_run_starts (
    job_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    admitted INTEGER NOT NULL,
    PRIMARY KEY (job_id, started_at)
);

CREATE TRIGGER job_run_accounting AFTER INSERT ON job_runs BEGIN
    SELECT RAISE(ABORT, 'job run number already issued')
    WHERE NEW.run_number <= (SELECT last_number FROM job_run_totals WHERE job_id = NEW.job_id);
    INSERT INTO job_run_totals VALUES (NEW.job_id, NEW.run_number, NEW.state != 'skipped')
    ON CONFLICT(job_id) DO UPDATE SET
        last_number = excluded.last_number, admitted = admitted + excluded.admitted;
    DELETE FROM job_run_starts WHERE job_id = NEW.job_id AND started_at < NEW.started_at - 172800;
    INSERT INTO job_run_starts SELECT NEW.job_id, NEW.started_at, 1 WHERE NEW.state != 'skipped'
    ON CONFLICT(job_id, started_at) DO UPDATE SET admitted = admitted + 1;
END;
