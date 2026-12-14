import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import type {
  BuildVersion,
  DaemonMaintenance,
  DaemonUpdateState,
  Versions,
} from "./generated/v3-http-api.schema";
import { serverFetch } from "./protocol-guard";
import { SequentialReader } from "./sequential-reader";

export type {
  BuildVersion,
  DaemonMaintenance,
  DaemonMaintenanceAction,
  Versions,
} from "./generated/v3-http-api.schema";
export type UpdateState = DaemonUpdateState;
export { WEB_BUILD, webBuildChanged } from "./web-build";

export const UPDATE_LABELS: Record<UpdateState, string> = {
  available: text("versions.state.available"),
  current: text("versions.state.current"),
  ahead: text("versions.state.ahead"),
  unknown: text("versions.state.unknown"),
};

export function equalVersions(left: Versions | null, right: Versions | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const normalize = (value: Versions) =>
    JSON.stringify({
      ...value,
      // The Server serializes a HashMap, so equivalent Host entries can arrive in any order.
      daemons: Object.fromEntries(
        Object.entries(value.daemons).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    });
  return normalize(left) === normalize(right);
}

function isBuild(value: unknown): value is BuildVersion {
  if (!value || typeof value !== "object") return false;
  const v = value as BuildVersion;
  return typeof v.version === "string" && (typeof v.commit === "string" || v.commit === null);
}

export function parseVersions(value: unknown): Versions | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Versions;
  if (
    !isBuild(v.server) ||
    (v.web !== null && !isBuild(v.web)) ||
    !v.daemons ||
    typeof v.daemons !== "object"
  )
    return null;
  if (
    v.latestDaemon !== null &&
    (!v.latestDaemon ||
      typeof v.latestDaemon.checkedAt !== "number" ||
      !(typeof v.latestDaemon.version === "string" || v.latestDaemon.version === null))
  )
    return null;
  for (const daemon of Object.values(v.daemons)) {
    if (
      !daemon ||
      !(typeof daemon.version === "string" || daemon.version === null) ||
      !Object.hasOwn(UPDATE_LABELS, daemon.update) ||
      !daemon.activity ||
      !Number.isInteger(daemon.activity.activeAgents) ||
      !Number.isInteger(daemon.activity.terminals) ||
      !isMaintenance(daemon.maintenance)
    )
      return null;
  }
  return v;
}

/** How long one read of the versions may take, body included. */
const VERSIONS_READ_LIMIT_MS = 10_000;

/** The versions the page read last, for messages raised outside the shell that reads them. */
const lastRead = signal<Versions | null>(null);

/** Reads the deployed versions again when the control connection says they may have changed. */
export interface VersionsSync {
  /** The control connection was welcomed: changes made while it was down are not replayed. */
  connected(): void;
  /** The Server said what `/api/versions` reports changed, or sent a new layout whose Panes the
   * activity counts follow. */
  changed(): void;
}

/** The deployed versions for the current scope. Nothing reads on a clock: they are read at
 * start, on the control connection's news, and on returning visible or online after missing
 * that news. A failed read clears them rather than keep claims that may be stale, until the next
 * of those events reads them again. */
export function deployedVersions(): { versions: Accessor<Versions | null>; sync: VersionsSync } {
  const versions = signal<Versions | null>(null, { equals: equalVersions });
  const enabled = () => document.visibilityState === "visible" && navigator.onLine;
  const reader = new SequentialReader<Versions>({
    name: "versions",
    load: async (signal) => {
      // A response that never finishes would hold back every later read, so it fails instead.
      const limit = new AbortController();
      const timer = window.setTimeout(
        () => limit.abort(new DOMException("versions read timed out", "TimeoutError")),
        VERSIONS_READ_LIMIT_MS,
      );
      try {
        const response = await serverFetch("/api/versions", {
          credentials: "same-origin",
          cache: "no-store",
          signal: AbortSignal.any([signal, limit.signal]),
        });
        if (!response.ok) throw new Error(`versions ${response.status}`);
        const next = parseVersions(await response.json());
        if (!next) throw new Error("malformed versions");
        return next;
      } finally {
        window.clearTimeout(timer);
      }
    },
    onValue: (next) => {
      versions.set(next);
      lastRead.set(next);
    },
    onFailure: () => {
      versions.set(null);
      lastRead.set(null);
    },
    equals: equalVersions,
    enabled,
  });
  const wake = () => {
    if (enabled()) reader.refresh();
    else reader.pause();
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  window.addEventListener("offline", wake);
  wake();
  onCleanup(() => {
    reader.stop();
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
    window.removeEventListener("offline", wake);
  });
  return {
    versions,
    sync: { connected: wake, changed: wake },
  };
}

function isMaintenance(value: unknown): value is DaemonMaintenance | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const maintenance = value as DaemonMaintenance;
  return (
    typeof maintenance.operationId === "string" &&
    [
      "upgrade",
      "restartDaemon",
      "restartAllHosts",
      "restartAgentHosts",
      "restartTerminalHost",
    ].includes(maintenance.action) &&
    ["running", "succeeded", "failed"].includes(maintenance.state) &&
    typeof maintenance.phase === "string" &&
    typeof maintenance.summary === "string" &&
    (typeof maintenance.detail === "string" || maintenance.detail === null) &&
    (typeof maintenance.targetVersion === "string" || maintenance.targetVersion === null) &&
    typeof maintenance.startedAt === "number" &&
    typeof maintenance.updatedAt === "number"
  );
}

export interface OutdatedTerminalHost {
  generation: number;
  targetGeneration: number;
  terminals: number;
  maintenanceRunning: boolean;
}

/** Whether `daemonId`'s Terminal Host runs an older generation than the connected Daemon ships. */
export function outdatedTerminalHost(
  versions: Versions | null | undefined,
  daemonId: string,
): OutdatedTerminalHost | null {
  const daemon = versions?.daemons[daemonId];
  if (!daemon) return null;
  const host = (daemon.hosts ?? []).find((entry) => entry.kind === "terminal");
  if (!host || host.generation == null || host.generation >= host.targetGeneration) {
    return null;
  }
  return {
    generation: host.generation,
    targetGeneration: host.targetGeneration,
    terminals: daemon.activity.terminals,
    maintenanceRunning: daemon.maintenance?.state === "running",
  };
}

/** What Stoa on the Host `daemonId` is doing to itself now, as its status line names it: an
 * upgrade, or a restart of it or its processes. The Server ends an upgrade only once the new Daemon
 * has its Agent sessions back, so a Host already on the target version is recovering them. */
export function hostMaintenanceLabel(
  versions: Versions | null | undefined,
  daemonId: string,
): string | null {
  const daemon = versions?.daemons[daemonId];
  const maintenance = daemon?.maintenance;
  if (maintenance?.state !== "running") return null;
  if (maintenance.action !== "upgrade") return text("versions.hostActivity.restarting");
  return daemon?.version && daemon.version === maintenance.targetVersion
    ? text("versions.hostActivity.recovering")
    : text("versions.hostActivity.updating");
}

/** `hostUpdateNote` from the versions the page read last. */
export function lastReadHostUpdateNote(daemonId: string): string | null {
  return hostUpdateNote(lastRead.peek(), daemonId);
}

/**
 * Why a Host may not know a request, when its Stoa is behind: an upgrade under way, or a newer
 * release it has yet to take. Null when the Host is current or nothing is known about it.
 */
export function hostUpdateNote(versions: Versions | null, daemonId: string): string | null {
  const daemon = versions?.daemons[daemonId];
  const current = daemon?.version;
  const latest = versions?.latestDaemon?.version;
  if (!daemon || !current) return null;
  const maintenance = daemon.maintenance;
  if (maintenance?.state === "running" && maintenance.action === "upgrade") {
    const target = maintenance.targetVersion ?? latest;
    return target != null
      ? text("versions.hostNote.upgrading", { current, target })
      : text("versions.hostNote.upgradingToNew", { current });
  }
  if (daemon.update !== "available") return null;
  return latest
    ? text("versions.hostNote.outdatedWithLatest", { current, latest })
    : text("versions.hostNote.outdated", { current });
}

/**
 * Calls `announce` once each time the Host on screen reports a Stoa version other than the one it
 * reported before, as after the Server's automatic upgrade, once no maintenance of it runs: a new
 * Daemon reports its version as it connects, before it has its Agent sessions back. Choosing
 * another Host, or a Host whose version is not known, announces nothing.
 */
export function announceHostUpgrades(
  daemonId: Accessor<string | null>,
  versions: Accessor<Versions | null>,
  announce: (daemonId: string, version: string) => void,
) {
  let seen: { id: string; version: string } | null = null;
  effect(() => {
    const id = daemonId();
    const daemon = id ? versions()?.daemons[id] : null;
    const version = daemon?.version;
    if (!id || !version || daemon.maintenance?.state === "running") return;
    const before = seen;
    seen = { id, version };
    if (before?.id === id && before.version !== version) untrack(() => announce(id, version));
  });
}
