import { text } from "@/i18n/text";
import type { OpenedBootstrap } from "./e2e/stored-state";
import type { ChangeBatch, DaemonConnectionStatus } from "./generated/v3-server-message.schema";
import { applyBatch, type Projection, projectionFromSnapshot, updateDaemonStatus } from "./model";

/** Publish Host placeholders and the global cursor, but only publish content of unlocked Hosts. */
export function withoutLockedHosts(
  current: Projection,
  ready: (daemonId: string) => boolean,
): Projection {
  const unlocked = new Set(Object.keys(current.daemons).filter(ready));
  if (unlocked.size === Object.keys(current.daemons).length) return current;
  const workspaces = Object.fromEntries(
    Object.entries(current.workspaces).filter(([, workspace]) => unlocked.has(workspace.daemonId)),
  );
  const tabs = Object.fromEntries(
    Object.entries(current.tabs).filter(([, tab]) => Boolean(workspaces[tab.workspaceId])),
  );
  const panes = new Set(Object.values(tabs).flatMap((tab) => Object.keys(tab.panes)));
  const select = <T>(values: Record<string, T>, allowed: Set<string>): Record<string, T> =>
    Object.fromEntries(Object.entries(values).filter(([id]) => allowed.has(id)));
  return {
    ...current,
    workspaceIndex: {
      ...current.workspaceIndex,
      workspaceIds: current.workspaceIndex.workspaceIds.filter((id) => Boolean(workspaces[id])),
    },
    workspaces,
    tabs,
    agentStatuses: select(current.agentStatuses, panes),
    terminalCommands: select(current.terminalCommands, unlocked),
    terminalDirectories: select(current.terminalDirectories, unlocked),
    hostAgents: select(current.hostAgents, unlocked),
    hostJobs: select(current.hostJobs, unlocked),
  };
}

export class ProjectionTargetMissing extends Error {}

function withHostStatus(state: Projection, status: HostStatus): Projection {
  return updateDaemonStatus(
    state,
    status.daemonId,
    status.status,
    status.lastSeenAt,
    status.sleeping ?? false,
  );
}

/** Owns the authoritative cursor, apart from the views that read it. */
/** A Host's connection status as the Server announced it. */
export interface HostStatus {
  daemonId: string;
  status: DaemonConnectionStatus;
  lastSeenAt?: string | null;
  sleeping?: boolean;
}

export class ProjectionSync {
  private listeners = new Set<() => void>();
  private loading: Promise<Projection> | null = null;
  /** Statuses announced while a snapshot is read. Status messages do not advance the sequence a
   * snapshot is compared by, so the snapshot may predate them and they are applied to it again. */
  private statusesWhileLoading = new Map<string, HostStatus>();
  /**
   * @param confirm Asks the Server, on the ordered control connection, for everything after a
   * sequence. It resolves `true` once the Server's answer has arrived, so every batch the Server
   * had is applied, and `false` at once when there is no connection to ask.
   * @param onLag The Server answered but the projection still lacks what was expected.
   */
  constructor(
    private current: Projection | null,
    private load: () => Promise<OpenedBootstrap>,
    private confirm: (after: number) => Promise<boolean> = async () => false,
    private onLag: () => void = () => {},
  ) {}
  get = () => this.current;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  update(next: Projection) {
    this.current = next;
    for (const notify of this.listeners) notify();
  }
  apply(batch: ChangeBatch) {
    if (this.current) this.update(applyBatch(this.current, batch));
  }
  hostStatus(status: HostStatus) {
    if (this.loading) this.statusesWhileLoading.set(status.daemonId, status);
    if (this.current) this.update(withHostStatus(this.current, status));
  }
  reload = (): Promise<Projection> => {
    if (this.loading) return this.loading;
    this.statusesWhileLoading.clear();
    const loading = this.load().then((value) => {
      let snapshot = projectionFromSnapshot(value);
      for (const status of this.statusesWhileLoading.values())
        snapshot = withHostStatus(snapshot, status);
      this.statusesWhileLoading.clear();
      if (!this.current || snapshot.sequence >= this.current.sequence) this.update(snapshot);
      return this.current as Projection;
    });
    this.loading = loading;
    void loading
      .finally(() => {
        if (this.loading === loading) this.loading = null;
      })
      .catch(() => {});
    return loading;
  };
  refresh = async () => {
    const previous = this.loading;
    if (previous) await previous.catch(() => {});
    return this.reload();
  };
  async refreshUnlockedWorkspaces(ready: (host: string) => boolean) {
    // A bootstrap already running might finish with the old key view. Check its
    // result before deciding whether the newly unlocked data needs another read.
    const pending = this.loading;
    if (pending) await pending;
    if (!this.current?.unopenedHosts?.some(ready)) return false;
    await this.reload();
    return true;
  }
  /** Waits until the projection holds what `check` expects: the Server's answer to a confirmation
   * brings every batch it had, and only what that still lacks is read as a snapshot. */
  async ensure(check: (value: Projection) => boolean, missingTarget = false) {
    if (this.current && check(this.current)) return;
    const answered = await new Promise<boolean>((resolve) => {
      const unsubscribe = this.subscribe(() => {
        if (this.current && check(this.current)) finish(false);
      });
      const finish = (value: boolean) => {
        unsubscribe();
        resolve(value);
      };
      void this.confirm(this.current?.sequence ?? 0).then(finish);
    });
    if (this.current && check(this.current)) return;
    if (answered && !this.loading) this.onLag();
    // An already-running reload can have captured state before this operation committed.
    const previous = this.loading;
    if (previous) {
      await previous;
      if (this.current && check(this.current)) return;
    }
    const snapshot = await this.reload();
    if (!check(snapshot) && missingTarget)
      throw new ProjectionTargetMissing(text("shell.sync.paneGone"));
    if (!check(snapshot)) throw new Error(text("shell.sync.resultUnconfirmed"));
  }
  ensureSequence = (sequence: number) => this.ensure((value) => value.sequence >= sequence);
  ensurePane = (paneId: string) =>
    this.ensure(
      (value) => Object.values(value.tabs).some((tab) => Boolean(tab.panes[paneId])),
      true,
    );
}

export const CONTROL_HEARTBEAT_MS = 15_000;
export const CONTROL_DEADLINE_MS = 10_000;

/** A socket remaining OPEN does not prove that its peer can still receive/respond. */
export class ControlHeartbeat {
  private timer: number | undefined;
  private deadline: number | undefined;
  private nonce: string | null = null;
  constructor(
    private send: (nonce: string, afterSequence?: number) => void,
    private expired: () => void,
  ) {}
  start() {
    this.stop();
    this.ping();
    this.timer = window.setInterval(() => this.ping(), CONTROL_HEARTBEAT_MS);
  }
  ping(afterSequence?: number) {
    // A foreground check may supersede an outstanding ordinary ping, with the same deadline.
    if (this.nonce && afterSequence === undefined) return;
    this.nonce = crypto.randomUUID();
    this.deadline ??= window.setTimeout(() => {
      this.stop();
      this.expired();
    }, CONTROL_DEADLINE_MS);
    this.send(this.nonce, afterSequence);
  }
  pong(nonce: string) {
    if (nonce !== this.nonce) return;
    window.clearTimeout(this.deadline);
    this.deadline = undefined;
    this.nonce = null;
  }
  stop() {
    window.clearTimeout(this.deadline);
    window.clearInterval(this.timer);
    this.deadline = this.timer = undefined;
    this.nonce = null;
  }
}
