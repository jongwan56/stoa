import { type Child, computed, type MaybeAccessor, read, Show, signal, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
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
import { LoaderCircle, TriangleAlert } from "@/ui/icons";
import { Tooltip } from "@/ui/tooltip";
import { api } from "../api";
import type {
  AgentPaneHostUpdate,
  AgentPaneStatus,
  DaemonConnectionStatus,
  Tab,
} from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import { type OutdatedTerminalHost, outdatedTerminalHost, type Versions } from "../versions";

type Pane = Tab["panes"][string];

type ReplacementTarget =
  | {
      kind: "agent";
      paneId: string;
      daemonId: string;
      hostUpdate: AgentPaneHostUpdate;
      running: boolean;
      maintenanceRunning: boolean;
      activeAgents: number;
      terminals: number;
    }
  | {
      kind: "terminal";
      paneId: string;
      daemonId: string;
      terminal: OutdatedTerminalHost;
      activeAgents: number;
    };

export interface PaneHostUpdateButtonProps {
  pane: MaybeAccessor<Pane | undefined>;
  daemonId: MaybeAccessor<string>;
  daemonStatus: MaybeAccessor<DaemonConnectionStatus>;
  agentStatus: MaybeAccessor<AgentPaneStatus | undefined>;
  versions: MaybeAccessor<Versions | null>;
  /** Renders a 44px round icon button for the compact mobile header. */
  mobile?: boolean;
  class?: string;
}

/** Shows an outdated Host indicator in a Pane header (Agent or Terminal, desktop or mobile)
 * and opens a confirmation dialog to replace only that Pane's Host. */
export function PaneHostUpdateButton(props: PaneHostUpdateButtonProps): Child {
  const open = signal(false);
  const requesting = signal(false);
  const requestError = signal<string | null>(null);

  const target = computed<ReplacementTarget | null>(() => {
    if (read(props.daemonStatus) !== "online") return null;
    const pane = read(props.pane);
    const daemonId = read(props.daemonId);
    if (!pane || !daemonId) return null;
    const versions = read(props.versions);
    const daemon = versions?.daemons[daemonId];

    if (pane.content.type === "rootAgent") {
      const status = read(props.agentStatus);
      const hostUpdate = status?.hostUpdate;
      if (!hostUpdate) return null;
      return {
        kind: "agent",
        paneId: pane.id,
        daemonId,
        hostUpdate,
        running: status.state === "running",
        maintenanceRunning: daemon?.maintenance?.state === "running",
        activeAgents: daemon?.activity.activeAgents ?? 0,
        terminals: daemon?.activity.terminals ?? 0,
      };
    }

    if (pane.content.type === "terminal") {
      const terminal = outdatedTerminalHost(versions, daemonId);
      if (!terminal) return null;
      return {
        kind: "terminal",
        paneId: pane.id,
        daemonId,
        terminal,
        activeAgents: daemon?.activity.activeAgents ?? 0,
      };
    }

    return null;
  });

  function openDialog() {
    requestError.set(null);
    open.set(true);
  }

  async function confirmReplace() {
    const current = untrack(target);
    if (!current) return;
    requesting.set(true);
    requestError.set(null);
    try {
      if (current.kind === "terminal") {
        await api.startDaemonMaintenance(current.daemonId, "restartTerminalHost");
      } else if (current.hostUpdate.canMove) {
        await api.forceMoveAgentPane(current.daemonId, current.paneId);
      } else {
        await api.startDaemonMaintenance(current.daemonId, "restartAgentHosts");
      }
      open.set(false);
    } catch (error) {
      requestError.set(error instanceof Error ? error.message : text("versions.paneUpdate.failed"));
    } finally {
      requesting.set(false);
    }
  }

  const descriptor = computed(() => {
    const current = target();
    if (!current) return null;
    return describeTarget(current);
  });

  return (
    <Show when={() => Boolean(descriptor())}>
      {() => {
        const info = () => descriptor() as TargetDescriptor;
        return (
          <>
            {props.mobile ? (
              <IconButton
                label={() => info().tooltip}
                tooltip
                class={() =>
                  cn(
                    "pane-host-update-button size-11 flex-none rounded-full text-warning hover:bg-interactive-hover active:bg-interactive-pressed [&>svg]:size-5",
                    props.class,
                  )
                }
                onClick={openDialog}
              >
                <TriangleAlert />
              </IconButton>
            ) : (
              <Tooltip content={() => info().tooltip}>
                {(trigger) => (
                  <Button
                    ref={trigger.ref}
                    variant="ghost"
                    size="sm"
                    aria-label={() => info().tooltip}
                    class={() =>
                      cn(
                        "pane-host-update-button h-8 gap-1 px-2 text-caption font-medium text-warning hover:bg-interactive-hover active:bg-interactive-pressed [&_svg]:size-3.5",
                        props.class,
                      )
                    }
                    onClick={openDialog}
                  >
                    <TriangleAlert />
                    <span class="pane-host-update-label">{() => info().badge}</span>
                  </Button>
                )}
              </Tooltip>
            )}
            <AlertDialog
              open={open}
              onOpenChange={(next) => {
                if (!next && !untrack(requesting)) {
                  open.set(false);
                  requestError.set(null);
                }
              }}
            >
              <AlertDialogContent>
                <AlertDialogTitle>{() => info().title}</AlertDialogTitle>
                <AlertDialogDescription>{() => info().description}</AlertDialogDescription>
                <Show when={requestError}>{(message) => <Alert>{message}</Alert>}</Show>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={requesting}>
                    {text("versions.paneUpdate.cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    variant={() => (info().destructive ? "destructive" : "default")}
                    disabled={() => requesting() || info().busy}
                    onClick={() => void confirmReplace()}
                  >
                    {() => (requesting() ? <LoaderCircle class="animate-spin" /> : null)}
                    {() => info().actionLabel}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        );
      }}
    </Show>
  );
}

interface TargetDescriptor {
  incompatible: boolean;
  badge: string;
  tooltip: string;
  title: string;
  description: string;
  actionLabel: string;
  destructive: boolean;
  busy: boolean;
}

function describeTarget(target: ReplacementTarget): TargetDescriptor {
  if (target.kind === "agent") {
    const { generation, targetGeneration, compatible, canMove, resumable } = target.hostUpdate;
    const range = { generation, target: targetGeneration };
    const badge = compatible
      ? text("versions.paneUpdate.badgeOlder")
      : text("versions.paneUpdate.badgeIncompatible");

    if (canMove) {
      const description = target.running
        ? resumable
          ? "versions.paneUpdate.agent.moveRunningResumable"
          : "versions.paneUpdate.agent.moveRunningNotResumable"
        : resumable
          ? "versions.paneUpdate.agent.moveResumable"
          : "versions.paneUpdate.agent.moveNotResumable";
      return {
        incompatible: !compatible,
        badge,
        tooltip: compatible
          ? text("versions.paneUpdate.agent.tooltipMove", range)
          : text("versions.paneUpdate.agent.tooltipMoveIncompatible", range),
        title: text("versions.paneUpdate.agent.moveTitle"),
        description: text(description, range),
        actionLabel: target.running
          ? text("versions.paneUpdate.agent.moveStopAndReplace")
          : text("versions.paneUpdate.agent.moveReplace"),
        destructive: target.running || !resumable,
        busy: false,
      };
    }

    return {
      incompatible: !compatible,
      badge,
      tooltip: compatible
        ? text("versions.paneUpdate.agent.tooltipRestart", range)
        : text("versions.paneUpdate.agent.tooltipRestartIncompatible", range),
      title: text("versions.maintenance.title.restartAgentHosts"),
      description: text("versions.paneUpdate.agent.restartDescription", {
        ...range,
        agents: text("versions.count.runningAgents", { count: target.activeAgents }),
        openTerminals: text("versions.count.openTerminals", { count: target.terminals }),
      }),
      actionLabel: text("versions.maintenance.confirm.restartAgentHosts"),
      destructive: true,
      busy: target.maintenanceRunning,
    };
  }

  const { generation, targetGeneration, terminals, maintenanceRunning } = target.terminal;
  const range = { generation, target: targetGeneration };
  return {
    incompatible: false,
    badge: text("versions.paneUpdate.badgeOlder"),
    tooltip: text("versions.paneUpdate.terminal.tooltipRestart", range),
    title: text("versions.maintenance.title.restartTerminalHost"),
    description: text("versions.paneUpdate.terminal.restartDescription", {
      ...range,
      openTerminals: text("versions.count.openTerminals", { count: terminals }),
      agents: text("versions.count.runningAgents", { count: target.activeAgents }),
    }),
    actionLabel: text("versions.maintenance.confirm.restartTerminalHost"),
    destructive: true,
    busy: maintenanceRunning,
  };
}
