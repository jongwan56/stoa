-- baseline: the Server schema of Stoa 1.0.0, replacing the clean cutover's migrations 0001-0008
CREATE TABLE daemons (
    id TEXT PRIMARY KEY,
    credential_hash TEXT,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_seen_at TEXT,
    identity_key TEXT,
    removal_revision INTEGER NOT NULL DEFAULT 0 CHECK (removal_revision >= 0),
    rotation_pending INTEGER NOT NULL DEFAULT 0 CHECK (rotation_pending IN (0, 1)),
    key_generation_floor INTEGER NOT NULL DEFAULT 0,
    key_reset_requested_at INTEGER,
    sealed_profile TEXT
);

CREATE TABLE daemon_install_sessions (
    id TEXT PRIMARY KEY,
    polling_secret_hash TEXT NOT NULL UNIQUE,
    user_code TEXT NOT NULL UNIQUE,
    hostname TEXT NOT NULL,
    platform TEXT NOT NULL,
    architecture TEXT NOT NULL,
    daemon_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
    approved_daemon_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_polled_at TEXT,
    requested_daemon_id TEXT REFERENCES daemons(id),
    -- A new Host's install sends the verifier of the secret in the approval link it prints.
    -- Approving such a Host needs the proof and pairs the approving device with it: the
    -- pairing's invite ID and the device, which the install's poll returns.
    verifier TEXT,
    approved_by_device TEXT REFERENCES access_devices(id) ON DELETE SET NULL,
    approval_invite_id TEXT
);
CREATE INDEX daemon_install_sessions_expiry_idx ON daemon_install_sessions(expires_at);

CREATE TABLE workspace_index (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
INSERT INTO workspace_index(id, revision) VALUES (1, 0);

CREATE TABLE mutation_receipts (
    mutation_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    receipt_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    device_id TEXT
);

CREATE TABLE change_log (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    mutation_id TEXT,
    batch_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    change_daemons TEXT
);
CREATE INDEX change_log_created_idx ON change_log(created_at);

CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    daemon_id TEXT REFERENCES daemons(id),
    position INTEGER NOT NULL CHECK (position >= 0),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    identity_revision INTEGER NOT NULL DEFAULT 0,
    recovery_origin TEXT,
    sealed_name TEXT,
    forked INTEGER NOT NULL DEFAULT 0,
    sealed_ai_title TEXT,
    sealed_ai_description TEXT,
    sealed_manual_title TEXT
);
CREATE INDEX workspaces_position_idx ON workspaces(position);
CREATE INDEX workspaces_daemon_position_idx ON workspaces(daemon_id, position, id);
CREATE UNIQUE INDEX workspaces_recovery_origin ON workspaces(recovery_origin);

CREATE TABLE tabs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    layout_json TEXT NOT NULL,
    identity_revision INTEGER NOT NULL DEFAULT 0,
    recovery_origin TEXT,
    sealed_name TEXT,
    forked INTEGER NOT NULL DEFAULT 0,
    sealed_ai_title TEXT,
    sealed_ai_description TEXT,
    sealed_manual_title TEXT
);
CREATE INDEX tabs_workspace_position_idx ON tabs(workspace_id, position);
CREATE UNIQUE INDEX tabs_recovery_origin ON tabs(recovery_origin);

CREATE TABLE panes (
    id TEXT PRIMARY KEY,
    tab_id TEXT NOT NULL REFERENCES tabs(id) ON DELETE CASCADE,
    identity_revision INTEGER NOT NULL DEFAULT 0,
    recovery_origin TEXT,
    native_title_named INTEGER NOT NULL DEFAULT 0 CHECK (native_title_named IN (0, 1)),
    notification_mode TEXT NOT NULL DEFAULT 'all'
        CHECK (notification_mode IN ('all', 'questions')),
    structure_json TEXT,
    sealed_content TEXT,
    session_tag TEXT,
    subagent_tag TEXT,
    sealed_ai_title TEXT,
    sealed_ai_description TEXT,
    sealed_manual_title TEXT,
    sealed_native_title TEXT,
    sealed_recovery_cwd TEXT
);
CREATE INDEX panes_tab_idx ON panes(tab_id);
CREATE UNIQUE INDEX panes_recovery_origin ON panes(recovery_origin);

CREATE TABLE closed_items (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('workspace', 'tab', 'pane')),
    pane_count INTEGER NOT NULL,
    closed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    daemon_id TEXT,
    sealed_snapshot_json TEXT,
    sealed_summary TEXT
);
CREATE INDEX closed_items_daemon ON closed_items(daemon_id, sequence DESC);

CREATE TABLE access_bundles (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    name TEXT,
    agent_notification_mode TEXT NOT NULL DEFAULT 'all'
        CHECK (agent_notification_mode IN ('all', 'questions')),
    agent_notification_revision INTEGER NOT NULL DEFAULT 0
        CHECK (agent_notification_revision >= 0)
);

CREATE TABLE access_devices (
    id TEXT PRIMARY KEY,
    bundle_id TEXT NOT NULL REFERENCES access_bundles(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('device', 'temporary')),
    token_hash TEXT NOT NULL UNIQUE,
    notify_all INTEGER NOT NULL DEFAULT 0 CHECK (notify_all IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_active_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    encryption_key TEXT NOT NULL
);
CREATE INDEX access_devices_bundle ON access_devices(bundle_id);
CREATE TRIGGER access_device_encryption_key_immutable
BEFORE UPDATE OF encryption_key ON access_devices
WHEN NEW.encryption_key IS NOT OLD.encryption_key
BEGIN
    SELECT RAISE(ABORT, 'device encryption key is immutable');
END;

CREATE TABLE access_grants (
    bundle_id TEXT NOT NULL REFERENCES access_bundles(id) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (bundle_id, daemon_id)
);
CREATE INDEX access_grants_daemon ON access_grants(daemon_id);

CREATE TABLE access_invites (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('daemon', 'device')),
    daemon_id TEXT REFERENCES daemons(id) ON DELETE CASCADE,
    bundle_id TEXT REFERENCES access_bundles(id) ON DELETE CASCADE,
    created_by_device TEXT REFERENCES access_devices(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    redeemed_at TEXT,
    verifier TEXT,
    ring TEXT,
    issue_salt TEXT,
    issue_token_hash TEXT,
    CHECK (
        (kind = 'daemon' AND daemon_id IS NOT NULL)
        OR (kind = 'device' AND bundle_id IS NOT NULL)
    )
);

CREATE TABLE access_invite_ring_hosts (
    invite_id TEXT NOT NULL REFERENCES access_invites(id) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    PRIMARY KEY (invite_id, daemon_id)
);
CREATE INDEX access_invite_ring_hosts_by_daemon ON access_invite_ring_hosts(daemon_id);
CREATE TRIGGER access_invite_ring_host_removed AFTER DELETE ON access_invite_ring_hosts
BEGIN
    UPDATE access_invites SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ring = NULL
    WHERE id = OLD.invite_id AND ring IS NOT NULL;
END;

CREATE TABLE access_redemption_intents (
    intent_hash TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    result_json TEXT NOT NULL,
    cookie_salt TEXT,
    remember INTEGER NOT NULL CHECK (remember IN (0, 1)),
    expires_at TEXT NOT NULL,
    invalidated INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1))
);

CREATE TABLE access_redemption_hosts (
    intent_hash TEXT NOT NULL REFERENCES access_redemption_intents(intent_hash) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    PRIMARY KEY (intent_hash, daemon_id)
);
CREATE INDEX access_redemption_hosts_by_daemon ON access_redemption_hosts(daemon_id);
CREATE TRIGGER access_redemption_host_removed AFTER DELETE ON access_redemption_hosts
BEGIN
    UPDATE access_redemption_intents SET invalidated = 1, result_json = 'null', cookie_salt = NULL
    WHERE intent_hash = OLD.intent_hash;
END;

CREATE TABLE client_installations (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL CHECK (platform = 'android'),
    shell_version TEXT NOT NULL,
    push_provider TEXT NOT NULL CHECK (push_provider = 'fcm'),
    token_hash TEXT NOT NULL UNIQUE,
    token_nonce BLOB NOT NULL CHECK (length(token_nonce) = 24),
    token_ciphertext BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    revoked_at TEXT,
    device_id TEXT REFERENCES access_devices(id) ON DELETE CASCADE,
    -- The language the installation's Web asked in when it registered, so a generic Push it
    -- cannot open reads in that language.
    language TEXT NOT NULL
);
CREATE INDEX client_installations_active_idx ON client_installations(revoked_at, last_seen_at);

CREATE TABLE agent_outcomes (
    pane_id TEXT PRIMARY KEY REFERENCES panes(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('completed', 'failed', 'interrupted')),
    event_key TEXT NOT NULL,
    turn_id TEXT,
    stream_epoch TEXT NOT NULL,
    runtime_sequence INTEGER NOT NULL CHECK (runtime_sequence >= 0),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    completed_at INTEGER
);

CREATE TABLE agent_completion_events (
    pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
    event_key TEXT NOT NULL,
    turn_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    read_at TEXT,
    handled_at TEXT,
    has_attention INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (pane_id, event_key)
);

CREATE TABLE agent_completion_deliveries (
    pane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    installation_id TEXT NOT NULL REFERENCES client_installations(id) ON DELETE CASCADE,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    delivered_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    dismissed_at TEXT,
    dismiss_attempts INTEGER NOT NULL DEFAULT 0,
    next_dismiss_attempt_at TEXT,
    dismiss_error TEXT,
    PRIMARY KEY (pane_id, event_key, installation_id),
    FOREIGN KEY (pane_id, event_key)
        REFERENCES agent_completion_events(pane_id, event_key) ON DELETE CASCADE
);
CREATE INDEX agent_completion_deliveries_pending_idx
    ON agent_completion_deliveries(delivered_at, next_attempt_at);

CREATE TABLE pane_shares (
    id TEXT PRIMARY KEY,
    pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('read', 'write')),
    -- Whose notifications a guest's request goes to.
    created_by_bundle TEXT REFERENCES access_bundles(id) ON DELETE SET NULL,
    -- The share a guest forked this Pane from.
    forked_from TEXT REFERENCES pane_shares(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    key_share_id TEXT,
    issue_salt TEXT,
    issue_proof_hash TEXT,
    issued_by_device TEXT
);
CREATE INDEX pane_shares_pane ON pane_shares(pane_id);
CREATE INDEX pane_shares_forked_from ON pane_shares(forked_from);
CREATE INDEX pane_shares_key_share_id ON pane_shares(key_share_id);

CREATE TABLE pane_share_guests (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL REFERENCES pane_shares(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX pane_share_guests_share ON pane_share_guests(share_id);

CREATE TABLE share_key_hosts (
    key_share_id TEXT PRIMARY KEY,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1))
);
CREATE TRIGGER track_ended_share_key AFTER DELETE ON pane_shares
WHEN OLD.key_share_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pane_shares WHERE key_share_id = OLD.key_share_id)
BEGIN
    UPDATE share_key_hosts SET ended = 1 WHERE key_share_id = OLD.key_share_id;
END;

CREATE TABLE access_pane_requesters (
    pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
    bundle_id TEXT NOT NULL REFERENCES access_bundles(id) ON DELETE CASCADE,
    finished INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pane_id, bundle_id)
);

CREATE TABLE agent_turn_audiences (
    pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    bundles TEXT NOT NULL,
    PRIMARY KEY (pane_id, turn_id)
);

CREATE TABLE desktop_notification_presence (
    device_id TEXT PRIMARY KEY REFERENCES access_devices(id) ON DELETE CASCADE,
    feed_id TEXT NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    input_at TEXT,
    reported_at TEXT
);

CREATE TABLE notification_targets (
    pane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    desktop INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pane_id, event_key, device_id),
    FOREIGN KEY (pane_id, event_key)
        REFERENCES agent_completion_events(pane_id, event_key) ON DELETE CASCADE
);

CREATE TABLE notification_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    bundle_id TEXT NOT NULL REFERENCES access_bundles(id) ON DELETE CASCADE,
    -- Outcomes can exist without a Host attention event. They have a receipt but no delivery.
    outcome INTEGER NOT NULL DEFAULT 0,
    preferred_desktop TEXT,
    read_at TEXT,
    UNIQUE (pane_id, event_key, bundle_id, outcome),
    FOREIGN KEY (pane_id) REFERENCES panes(id) ON DELETE CASCADE
);
CREATE INDEX notification_receipts_read
    ON notification_receipts(bundle_id, read_at, pane_id, event_key);
CREATE TRIGGER notification_removed AFTER DELETE ON agent_completion_events BEGIN
    DELETE FROM notification_receipts WHERE pane_id=OLD.pane_id AND event_key=OLD.event_key AND NOT outcome;
END;
CREATE TRIGGER outcome_removed AFTER DELETE ON agent_outcomes BEGIN
    DELETE FROM notification_receipts WHERE pane_id=OLD.pane_id AND outcome AND read_at IS NULL;
END;
CREATE TRIGGER outcome_replaced AFTER UPDATE OF event_key ON agent_outcomes WHEN OLD.event_key!=NEW.event_key BEGIN
    DELETE FROM notification_receipts WHERE pane_id=OLD.pane_id AND event_key=OLD.event_key AND outcome AND read_at IS NULL;
END;
CREATE TRIGGER notification_question_resolved AFTER UPDATE OF read_at ON agent_completion_events
WHEN NEW.has_attention AND NEW.event_key LIKE 'question:%' AND NEW.read_at IS NOT NULL
BEGIN
    UPDATE notification_receipts SET read_at=NEW.read_at
    WHERE pane_id=NEW.pane_id AND event_key=NEW.event_key AND read_at IS NULL;
END;

CREATE TABLE agent_notification_contents (
    pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE,
    event_key TEXT NOT NULL,
    recipient TEXT NOT NULL,
    sealed TEXT NOT NULL,
    stream_epoch TEXT,
    runtime_sequence INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pane_id, event_key, recipient)
);

CREATE VIEW notification_push_state AS
SELECT j.pane_id,j.event_key,j.installation_id,r.read_at
FROM agent_completion_deliveries j
JOIN agent_completion_events e USING(pane_id,event_key)
JOIN client_installations i ON i.id=j.installation_id AND i.revoked_at IS NULL
JOIN access_devices d ON d.id=i.device_id
JOIN notification_receipts r
  ON NOT r.outcome AND r.bundle_id=d.bundle_id AND r.pane_id=e.pane_id AND r.event_key=e.event_key
WHERE EXISTS (
    SELECT 1 FROM panes p JOIN tabs t ON t.id=p.tab_id JOIN workspaces w ON w.id=t.workspace_id
    JOIN access_grants g ON g.daemon_id=w.daemon_id WHERE p.id=e.pane_id AND g.bundle_id=d.bundle_id);

CREATE TABLE daemon_maintenance_operations (
    daemon_id TEXT PRIMARY KEY REFERENCES daemons(id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL CHECK (action IN ('upgrade', 'restartDaemon', 'restartAllHosts', 'restartAgentHosts', 'restartTerminalHost')),
    state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
    phase TEXT NOT NULL,
    detail TEXT,
    target_version TEXT,
    started_runtime_id TEXT NOT NULL,
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    error_code TEXT,
    progress_report_id TEXT
);

CREATE TABLE host_key_generations (
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'active', 'retiring', 'retired', 'abandoned')),
    removal_revision INTEGER NOT NULL CHECK (removal_revision >= 0),
    previous_active INTEGER NOT NULL CHECK (previous_active >= 0 AND previous_active < generation),
    commitment TEXT NOT NULL,
    signature TEXT NOT NULL,
    PRIMARY KEY (daemon_id, generation)
);
CREATE UNIQUE INDEX host_key_generations_active
    ON host_key_generations(daemon_id) WHERE state = 'active';

CREATE TABLE host_key_envelopes (
    daemon_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('pair', 'introduce', 'self')),
    envelope TEXT NOT NULL,
    PRIMARY KEY (daemon_id, generation, device_id),
    FOREIGN KEY (daemon_id, generation)
        REFERENCES host_key_generations(daemon_id, generation) ON DELETE CASCADE
);
CREATE INDEX host_key_envelopes_by_device ON host_key_envelopes(device_id);

CREATE TABLE host_removals (
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    removal_revision INTEGER NOT NULL CHECK (removal_revision > 0),
    device_ids TEXT NOT NULL CHECK (json_valid(device_ids)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (daemon_id, removal_revision)
);

CREATE TABLE daemon_key_resets (
    id TEXT PRIMARY KEY,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    identity_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'expired', 'denied', 'superseded')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    approved_by TEXT REFERENCES access_devices(id) ON DELETE SET NULL,
    completed_at TEXT,
    next_generation INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX daemon_key_resets_pending
    ON daemon_key_resets(daemon_id) WHERE state = 'pending';

CREATE TABLE pending_pairings (
    invite_id TEXT PRIMARY KEY,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    hello TEXT CHECK (hello IS NULL OR json_valid(hello)),
    accept TEXT CHECK (accept IS NULL OR json_valid(accept)),
    rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected IN (0, 1)),
    expires_at TEXT NOT NULL,
    requested_key TEXT
);
CREATE INDEX pending_pairings_daemon ON pending_pairings(daemon_id, expires_at);

CREATE TABLE host_deliveries (
    id TEXT PRIMARY KEY,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    bundle_id TEXT NOT NULL REFERENCES access_bundles(id) ON DELETE CASCADE,
    sealed TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX host_deliveries_daemon ON host_deliveries(daemon_id, created_at, id);

CREATE TABLE host_registration_intents (
    device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    intent_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    delivery_id TEXT,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (device_id, daemon_id, intent_id)
);

CREATE TABLE pane_tag_aliases (
    daemon_id TEXT NOT NULL REFERENCES daemons(id) ON DELETE CASCADE,
    previous_tag TEXT NOT NULL,
    current_tag TEXT NOT NULL,
    PRIMARY KEY (daemon_id, previous_tag, current_tag)
);
CREATE INDEX pane_tag_aliases_current ON pane_tag_aliases(daemon_id, current_tag);

-- The Servers this one relays Push for (STOA_PUSH_RELAY_SERVICE): each proved it serves its
-- origin, and holds the key whose hash is kept here. An operator may block one.
CREATE TABLE push_relay_clients (
    origin TEXT PRIMARY KEY NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    registered_at TEXT NOT NULL,
    blocked_at TEXT
);

-- This Server's key for the relay it sends Push through (STOA_PUSH_RELAY_URL).
CREATE TABLE push_relay_registration (
    relay_origin TEXT PRIMARY KEY NOT NULL,
    key TEXT NOT NULL,
    registered_at TEXT NOT NULL
);

-- A durable position for each event when it first requests attention. A deleted event's position
-- is never reused by a later event.
CREATE TABLE notification_feed (
    position INTEGER PRIMARY KEY AUTOINCREMENT,
    pane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    UNIQUE (pane_id, event_key),
    FOREIGN KEY (pane_id, event_key)
        REFERENCES agent_completion_events(pane_id, event_key) ON DELETE CASCADE
);
CREATE TRIGGER notification_feed_insert AFTER INSERT ON agent_completion_events
WHEN NEW.has_attention BEGIN
    INSERT INTO notification_feed(pane_id, event_key) VALUES(NEW.pane_id, NEW.event_key);
END;
CREATE TRIGGER notification_feed_promote AFTER UPDATE OF has_attention ON agent_completion_events
WHEN NEW.has_attention AND NOT OLD.has_attention BEGIN
    INSERT INTO notification_feed(pane_id, event_key) VALUES(NEW.pane_id, NEW.event_key);
END;

-- Sibling confirmations and Host deliveries between two remembered devices of the same person
-- (docs/architecture/e2e.md#verified-siblings). A delivery carries one Host, so losing that Host
-- deletes it; removing either device deletes the message.
CREATE TABLE access_device_messages (
    id TEXT PRIMARY KEY,
    from_device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    to_device_id TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('link', 'ring')),
    daemon_id TEXT REFERENCES daemons(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    CHECK ((kind = 'ring') = (daemon_id IS NOT NULL))
);
CREATE INDEX access_device_messages_recipient ON access_device_messages(to_device_id, expires_at);

CREATE TABLE draft_owners (
    bundle_id TEXT PRIMARY KEY REFERENCES access_bundles(id) ON DELETE CASCADE,
    commitment TEXT NOT NULL,
    rotating INTEGER NOT NULL DEFAULT 0,
    history TEXT
);

CREATE TABLE draft_members (
    device_id TEXT PRIMARY KEY REFERENCES access_devices(id) ON DELETE CASCADE,
    bundle_id TEXT NOT NULL REFERENCES draft_owners(bundle_id) ON DELETE CASCADE,
    proof TEXT NOT NULL,
    envelope TEXT
);
CREATE INDEX draft_members_bundle ON draft_members(bundle_id);
CREATE TRIGGER draft_member_removed BEFORE DELETE ON access_devices
BEGIN
    UPDATE draft_owners SET rotating=1 WHERE bundle_id=OLD.bundle_id;
    UPDATE access_invites SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),ring=NULL
    WHERE bundle_id=OLD.bundle_id AND redeemed_at IS NULL AND EXISTS
      (SELECT 1 FROM draft_owners WHERE bundle_id=OLD.bundle_id);
END;
CREATE TRIGGER draft_member_moved BEFORE UPDATE OF bundle_id ON access_devices
WHEN OLD.bundle_id <> NEW.bundle_id
BEGIN
    UPDATE draft_owners SET rotating=1 WHERE bundle_id=OLD.bundle_id;
    UPDATE access_invites SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),ring=NULL
    WHERE bundle_id=OLD.bundle_id AND redeemed_at IS NULL AND EXISTS
      (SELECT 1 FROM draft_owners WHERE bundle_id=OLD.bundle_id);
    DELETE FROM draft_members WHERE device_id=OLD.id;
END;

-- Pane rows are removed while closed and recreated by Undo.
CREATE TABLE personal_drafts (
    bundle_id TEXT NOT NULL REFERENCES draft_owners(bundle_id) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    target TEXT NOT NULL,
    revision INTEGER NOT NULL,
    commitment TEXT NOT NULL,
    operation TEXT NOT NULL,
    sealed TEXT,
    parts TEXT NOT NULL,
    claim TEXT,
    modified INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (bundle_id, pane_id, target),
    FOREIGN KEY (bundle_id, daemon_id) REFERENCES access_grants(bundle_id, daemon_id) ON DELETE CASCADE
);
CREATE TABLE draft_parts (
    bundle_id TEXT NOT NULL REFERENCES draft_owners(bundle_id) ON DELETE CASCADE,
    daemon_id TEXT NOT NULL,
    pane_id TEXT NOT NULL,
    target TEXT NOT NULL,
    id TEXT NOT NULL,
    sealed BLOB NOT NULL,
    expires INTEGER DEFAULT (unixepoch()+86400),
    PRIMARY KEY (bundle_id, pane_id, target, id),
    FOREIGN KEY (bundle_id, daemon_id) REFERENCES access_grants(bundle_id, daemon_id) ON DELETE CASCADE
);
CREATE INDEX draft_part_expiry ON draft_parts(expires) WHERE expires IS NOT NULL;

-- Only a current draft member may offer a key. Receiving an offer does not
-- grant membership. The recipient must authenticate the sender and enroll.
CREATE TABLE draft_key_offers (
    sender TEXT NOT NULL REFERENCES draft_members(device_id) ON DELETE CASCADE,
    recipient TEXT NOT NULL REFERENCES access_devices(id) ON DELETE CASCADE,
    sealed TEXT NOT NULL,
    PRIMARY KEY (recipient, sender),
    CHECK (recipient <> sender)
);
CREATE INDEX draft_offers_sender ON draft_key_offers(sender);
CREATE TRIGGER draft_offers_moved BEFORE UPDATE OF bundle_id ON access_devices
WHEN OLD.bundle_id <> NEW.bundle_id
BEGIN
    DELETE FROM draft_key_offers WHERE recipient=OLD.id;
END;
CREATE TRIGGER draft_offers_rotate AFTER UPDATE OF rotating ON draft_owners
WHEN NEW.rotating=1
BEGIN
    DELETE FROM draft_key_offers WHERE sender IN
        (SELECT device_id FROM draft_members WHERE bundle_id=NEW.bundle_id);
END;
CREATE TRIGGER draft_offers_accepted AFTER INSERT ON draft_members
BEGIN
    DELETE FROM draft_key_offers WHERE recipient=NEW.device_id;
END;
