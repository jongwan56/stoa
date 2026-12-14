import {
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { locale, localizedText, text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";
import { IconButton } from "@/ui/icon-button";
import { Info, LoaderCircle, RefreshCw, RotateCw, TriangleAlert } from "@/ui/icons";
import { uniqueId } from "@/ui/popup";
import { api } from "../api";
import type { DaemonHostVersion } from "../generated/v3-http-api.schema";
import {
  type BuildVersion,
  type DaemonMaintenance,
  type DaemonMaintenanceAction,
  outdatedTerminalHost,
  UPDATE_LABELS,
  type UpdateState,
  type Versions,
  WEB_BUILD,
  webBuildChanged,
} from "../versions";
import { reloadNeeded } from "../web-update";
import { AppDialog } from "./app-dialog";
import { CopyCommand } from "./copy-command";
import {
  SettingsContentRow,
  SettingsDisclosure,
  SettingsGroup,
  SettingsRow,
} from "./settings-group";

export type Host = { id: string; name: string; status: string };
export function hostVersion(
  versions: Versions | null,
  host: Host,
): { version: string | null; update: UpdateState } {
  const record = host.status === "offline" ? undefined : versions?.daemons[host.id];
  return { version: record?.version ?? null, update: record?.update ?? "unknown" };
}
export function buildLabel(build: BuildVersion | null | undefined) {
  return build
    ? `${build.version}${build.commit ? ` · ${build.commit.slice(0, 7)}` : ""}`
    : text("versions.state.unknown");
}

export function webUpdateAvailable(versions: Versions | null) {
  return reloadNeeded() || webBuildChanged(WEB_BUILD, versions?.web ?? null);
}

export function WebUpdateDialog(props: {
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
}): Child {
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogContent>
        <AlertDialogTitle>{text("versions.webUpdate.title")}</AlertDialogTitle>
        <AlertDialogDescription>{text("versions.webUpdate.description")}</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>{text("versions.webUpdate.later")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => window.location.reload()}>
            {text("versions.webUpdate.update")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function HostVersionBadge(props: {
  versions: MaybeAccessor<Versions | null>;
  host: MaybeAccessor<Host>;
  compact?: boolean;
}): Child {
  const compact = props.compact ?? false;
  const info = computed(() => hostVersion(read(props.versions), read(props.host)), {
    equals: (a, b) => a.version === b.version && a.update === b.update,
  });
  return () => {
    const { version, update } = info();
    if (compact && update !== "available") return null;
    return (
      <span class="shrink-0 text-caption text-muted-foreground">
        {compact ? UPDATE_LABELS[update] : version ? `v${version}` : text("versions.badge.unknown")}
        {!compact && update === "available" ? ` · ${UPDATE_LABELS[update]}` : ""}
      </span>
    );
  };
}

/** What an outdated agent process is waiting for before Stoa can replace it. */
function AgentHostUpdateWait(props: {
  host: DaemonHostVersion;
  describePane?: (paneId: string) => string | null;
}): Child {
  const { host, describePane } = props;
  const waiting = host.waiting;
  const pane = waiting?.paneId ? (describePane?.(waiting.paneId) ?? null) : null;
  const incompatible = waiting?.reason === "incompatiblePanes";
  const handover = waiting?.reason === "openPanes" || waiting?.reason === "hostLimit";
  const connected =
    host.generation != null &&
    host.compatibleGeneration != null &&
    host.generation >= host.compatibleGeneration;
  const reason = (() => {
    switch (waiting?.reason) {
      case undefined:
        return text("versions.agentWait.preparingUpdate");
      case "openPanes":
      case "incompatiblePanes":
      case "hostLimit":
        return text(`versions.agentWait.${waiting.reason}`, { count: waiting.paneCount ?? 0 });
      case "preparing":
        return text("versions.agentWait.preparing");
      case "turn":
      case "background":
      case "request":
      case "rewind":
      case "notResumable":
        return pane
          ? text(`versions.agentWait.inPane.${waiting.reason}`, { pane })
          : text(`versions.agentWait.inSomePane.${waiting.reason}`);
      case "unknown":
        return text("versions.agentWait.unknown");
    }
  })();
  const title = incompatible
    ? text("versions.agentWait.titleIncompatible")
    : handover
      ? text("versions.agentWait.titleHandover")
      : text("versions.agentWait.titleWaiting");
  return (
    <SettingsContentRow>
      <div class="grid gap-1" role="status">
        <span class="text-ui">{title}</span>
        <p class="text-meta text-muted-foreground">{reason}</p>
        {waiting ? (
          <span class="text-meta text-muted-foreground">
            {text("versions.agentWait.since", {
              time: new Date(waiting.since * 1000).toLocaleString(locale, {
                month: "numeric",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              }),
            })}
          </span>
        ) : null}
      </div>
      <ProcessVersion host={host} />
      {incompatible ? (
        <CopyCommand
          command="stoa daemon restart --agent-hosts"
          label={text("versions.agentWait.copyReplaceCommand")}
        />
      ) : !handover && waiting ? (
        <p class="text-meta text-muted-foreground">
          {connected
            ? text("versions.agentWait.connected")
            : text("versions.agentWait.disconnected")}
        </p>
      ) : null}
    </SettingsContentRow>
  );
}

function ProcessVersion(props: {
  host: Pick<
    DaemonHostVersion,
    "version" | "generation" | "targetGeneration" | "compatibleGeneration"
  >;
}): Child {
  const { host } = props;
  if (host.version == null && host.generation == null) return null;
  return (
    <p class="flex flex-wrap items-baseline gap-2 text-meta text-muted-foreground">
      {host.version ? <code class="font-mono text-code">{host.version}</code> : null}
      {host.generation != null ? (
        <span>
          {processGeneration(host.generation, host.targetGeneration, host.compatibleGeneration)}
        </span>
      ) : null}
    </p>
  );
}

function processGeneration(generation: number, target: number, minimum: number | null | undefined) {
  const moving = generation !== target;
  if (minimum != null)
    return moving
      ? text("versions.process.generationTargetMinimum", { generation, target, minimum })
      : text("versions.process.generationMinimum", { generation, minimum });
  return moving
    ? text("versions.process.generationTarget", { generation, target })
    : text("versions.process.generation", { generation });
}

export function HostVersionDetails(props: {
  versions: MaybeAccessor<Versions | null>;
  host: MaybeAccessor<Host>;
  title?: string;
  /** Names a Pane of this Host for the user, such as by its Workspace and Tab. */
  describePane?: (paneId: string) => string | null;
  /** Rows that lead the group, before the Stoa version. */
  children?: Child;
}): Child {
  const versions = () => read(props.versions);
  const host = () => read(props.host);
  const groupId = uniqueId("host-update");
  const confirmAction = signal<DaemonMaintenanceAction | null>(null);
  const requesting = signal(false);
  const requestError = signal<string | null>(null);
  const localMaintenance = signal<DaemonMaintenance | null>(null);
  const info = () => hostVersion(versions(), host());
  const latest = () => versions()?.latestDaemon?.version;
  const daemon = () => versions()?.daemons[host().id];
  const activity = () => daemon()?.activity ?? { activeAgents: 0, terminals: 0 };
  const maintenance = () => daemon()?.maintenance ?? localMaintenance();
  const running = () => requesting() || maintenance()?.state === "running";
  const online = () => host().status === "online";
  const updatable = () => info().update === "available";
  const agentHostUpdate = () =>
    online()
      ? (daemon()?.hosts ?? []).find(
          (process) =>
            process.kind === "agent" &&
            (process.update === "automatic" ||
              (process.update === "deferred" && process.waiting != null)),
        )
      : undefined;
  const terminalHostOutdated = () =>
    online() ? outdatedTerminalHost(versions(), host().id) : null;
  // Stoa on the Host takes maintenance while it is connected or one of its operations runs.
  const reachable = () => online() || maintenance()?.state === "running";
  const versionStatus = () => {
    if (updatable() && latest()) return text("versions.host.newVersion", { version: latest() });
    const { update } = info();
    if (update === "current" || update === "ahead") return text("versions.state.current");
    return text("versions.host.cannotCheck");
  };
  async function startMaintenance() {
    const action = untrack(confirmAction);
    if (!action) return;
    requesting.set(true);
    requestError.set(null);
    try {
      const next = await api.startDaemonMaintenance(untrack(host).id, action);
      localMaintenance.set(next);
      confirmAction.set(null);
    } catch (error) {
      requestError.set(
        error instanceof Error ? error.message : text("versions.host.requestFailed"),
      );
    } finally {
      requesting.set(false);
    }
  }
  const manualUpgrade = () => (
    <SettingsContentRow>
      <p class="text-meta text-muted-foreground">{text("versions.host.manualUpgrade")}</p>
      <CopyCommand command="stoa daemon upgrade" label={text("versions.host.copyUpgradeCommand")} />
    </SettingsContentRow>
  );
  return (
    <SettingsGroup id={groupId} title={props.title ?? text("versions.host.title")}>
      {props.children}
      <SettingsRow
        label={text("versions.host.version")}
        description={
          <span class="flex flex-wrap items-baseline gap-2">
            <Show when={() => info().version}>
              {(version) => <code class="font-mono text-code text-foreground">{version}</code>}
            </Show>
            <span>{versionStatus}</span>
          </span>
        }
      >
        <Show when={() => updatable() && reachable()}>
          <Button
            variant="outline"
            disabled={() => !online() || running()}
            onClick={() => confirmAction.set("upgrade")}
          >
            <RefreshCw />
            {text("versions.host.update")}
          </Button>
        </Show>
      </SettingsRow>
      <Show when={() => updatable() && !reachable()}>{manualUpgrade}</Show>
      {() => {
        const current = maintenance();
        return current?.action === "upgrade" ? (
          <SettingsContentRow>
            <MaintenanceStatus maintenance={current} />
          </SettingsContentRow>
        ) : null;
      }}
      <Show when={requestError}>
        <SettingsContentRow>
          <Alert>{requestError}</Alert>
        </SettingsContentRow>
      </Show>
      <SettingsDisclosure label={text("versions.host.advanced")}>
        <Show when={reachable} fallback={<Show when={() => !updatable()}>{manualUpgrade}</Show>}>
          <SettingsRow label="Stoa" description={text("versions.host.restartDescription")}>
            <Button
              variant="outline"
              disabled={() => !online() || running()}
              onClick={() => confirmAction.set("restartDaemon")}
            >
              <RotateCw />
              {text("versions.host.restart")}
            </Button>
          </SettingsRow>
        </Show>
        {() => {
          const waiting = agentHostUpdate();
          return waiting ? (
            <AgentHostUpdateWait host={waiting} describePane={props.describePane} />
          ) : null;
        }}
        <Show when={() => Boolean(agentHostUpdate())}>
          <SettingsRow
            label={text("versions.host.agentProcess")}
            description={text("versions.host.agentProcessDescription")}
          >
            <Button
              variant="outline"
              disabled={() => !online() || running()}
              aria-label={text("versions.maintenance.confirm.restartAgentHosts")}
              onClick={() => confirmAction.set("restartAgentHosts")}
            >
              <TriangleAlert />
              {text("versions.host.replace")}
            </Button>
          </SettingsRow>
        </Show>
        {() => {
          const terminal = terminalHostOutdated();
          return terminal ? (
            <SettingsContentRow>
              <span class="text-ui">{text("versions.host.terminalKept")}</span>
              <ProcessVersion host={terminal} />
              <p class="text-meta text-muted-foreground">
                {text("versions.host.terminalKeptDescription")}
              </p>
            </SettingsContentRow>
          ) : null;
        }}
        <Show when={() => Boolean(terminalHostOutdated())}>
          <SettingsRow
            label={text("versions.host.terminalProcess")}
            description={text("versions.host.terminalProcessDescription")}
          >
            <Button
              variant="outline"
              disabled={() => !online() || running()}
              aria-label={text("versions.maintenance.confirm.restartTerminalHost")}
              onClick={() => confirmAction.set("restartTerminalHost")}
            >
              <TriangleAlert />
              {text("versions.host.replace")}
            </Button>
          </SettingsRow>
        </Show>
        <Show when={reachable}>
          <SettingsRow
            label={text("versions.host.allProcesses")}
            description={text("versions.host.allProcessesDescription")}
          >
            <Button
              variant="outline"
              disabled={() => !online() || running()}
              aria-label={text("versions.host.forceRestartAll")}
              onClick={() => confirmAction.set("restartAllHosts")}
            >
              <TriangleAlert />
              {text("versions.host.forceRestart")}
            </Button>
          </SettingsRow>
        </Show>
        {() => {
          const current = maintenance();
          if (!current) return null;
          return [
            current.action !== "upgrade" ? (
              <SettingsContentRow>
                <MaintenanceStatus maintenance={current} />
              </SettingsContentRow>
            ) : null,
            <MaintenanceDetail daemonId={host().id} maintenance={current} />,
          ];
        }}
      </SettingsDisclosure>
      <AlertDialog
        open={() => confirmAction() !== null}
        onOpenChange={(open) => {
          if (!open && !untrack(requesting)) confirmAction.set(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>{() => maintenanceTitle(confirmAction())}</AlertDialogTitle>
          <AlertDialogDescription>
            {() =>
              maintenanceDescription(confirmAction(), activity().activeAgents, activity().terminals)
            }
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={requesting}>
              {text("versions.host.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant={() =>
                isDestructiveMaintenance(confirmAction()) ? "destructive" : "default"
              }
              disabled={requesting}
              onClick={() => void startMaintenance()}
            >
              {() => (requesting() ? <LoaderCircle class="animate-spin" /> : null)}
              {() => maintenanceConfirmLabel(confirmAction())}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

export function MaintenanceStatus(props: { maintenance: DaemonMaintenance }): Child {
  const { maintenance } = props;
  const label =
    maintenance.state === "running"
      ? text("versions.maintenance.running")
      : maintenance.state === "succeeded"
        ? text("versions.maintenance.succeeded")
        : text("versions.maintenance.failed");
  return (
    <div class="grid gap-1 text-control" role={maintenance.state === "failed" ? "alert" : "status"}>
      <strong class="flex items-center gap-2">
        {maintenance.state === "running" ? <LoaderCircle class="animate-spin" /> : null}
        {label}
      </strong>
      {maintenance.summary ? (
        <span class="text-muted-foreground">{maintenance.summary}</span>
      ) : null}
    </div>
  );
}

export function MaintenanceDetail(props: {
  daemonId: string;
  maintenance: DaemonMaintenance;
}): Child {
  const { daemonId, maintenance } = props;
  const detail = signal("");
  effect(() => {
    const wire = maintenance.detail;
    if (!wire) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    void import("../e2e/runtime")
      .then(async ({ openSealedHostValue }) => {
        const value = await openSealedHostValue(daemonId, wire);
        const clear = value.clear as {
          operationId?: unknown;
          localized?: Parameters<typeof localizedText>[0];
        } | null;
        if (
          active &&
          value.purpose === "maintenance.detail" &&
          clear?.operationId === maintenance.operationId &&
          typeof clear.localized?.text === "string"
        )
          detail.set(localizedText(clear.localized));
      })
      .catch(() => {});
  });
  return (
    <Show when={detail}>
      <SettingsContentRow>
        <code class="font-mono text-code text-muted-foreground whitespace-pre-wrap wrap-anywhere select-text">
          {detail}
        </code>
      </SettingsContentRow>
    </Show>
  );
}

function isDestructiveMaintenance(action: DaemonMaintenanceAction | null) {
  return (
    action === "restartAllHosts" ||
    action === "restartAgentHosts" ||
    action === "restartTerminalHost"
  );
}

function maintenanceConfirmLabel(action: DaemonMaintenanceAction | null) {
  if (action === "restartAllHosts") return text("versions.maintenance.confirm.restartAllHosts");
  if (action === "restartAgentHosts") return text("versions.maintenance.confirm.restartAgentHosts");
  if (action === "restartTerminalHost")
    return text("versions.maintenance.confirm.restartTerminalHost");
  return text("versions.maintenance.confirm.other");
}

function maintenanceTitle(action: DaemonMaintenanceAction | null) {
  if (action === "upgrade") return text("versions.maintenance.title.upgrade");
  if (action === "restartDaemon") return text("versions.maintenance.title.restartDaemon");
  if (action === "restartAllHosts") return text("versions.maintenance.title.restartAllHosts");
  if (action === "restartAgentHosts") return text("versions.maintenance.title.restartAgentHosts");
  if (action === "restartTerminalHost")
    return text("versions.maintenance.title.restartTerminalHost");
  return text("versions.maintenance.title.other");
}

function maintenanceDescription(
  action: DaemonMaintenanceAction | null,
  activeAgents: number,
  terminals: number,
) {
  const counts = {
    agents: text("versions.count.runningAgents", { count: activeAgents }),
    terminals: text("versions.count.terminals", { count: terminals }),
    openTerminals: text("versions.count.openTerminals", { count: terminals }),
  };
  if (
    action === "restartAllHosts" ||
    action === "restartAgentHosts" ||
    action === "restartTerminalHost" ||
    action === "upgrade"
  )
    return text(`versions.maintenance.description.${action}`, counts);
  return text("versions.maintenance.description.restartDaemon", counts);
}

export function HostVersionButton(props: {
  versions: MaybeAccessor<Versions | null>;
  host: Host;
}): Child {
  const open = signal(false);
  return [
    <HostVersionBadge versions={props.versions} host={props.host} compact />,
    <IconButton
      label={text("versions.host.versionInfo", { name: props.host.name })}
      tooltip
      onClick={() => open.set(true)}
    >
      <Info />
    </IconButton>,
    <AppDialog
      open={open}
      onOpenChange={open.set}
      title={text("versions.host.versionTitle", { name: props.host.name })}
    >
      <HostVersionDetails versions={props.versions} host={props.host} />
    </AppDialog>,
  ];
}
