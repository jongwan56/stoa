/**
 * An Agent Pane's surface: the Pane's conversation controller and its channel to the Host, the
 * Agent Pane drawn over them (`AgentPane`), and what the surface says above it (the channel's
 * error, why the provider is blocked) or in its place (the agent cannot be opened, is being
 * reconnected, or needs its Agent Host replaced). The shell mounts it in an Agent Pane's place,
 * and a share link's page for its guest.
 */
import { agentText } from "@stoa/agent-core/agent-text";
import { ConversationController } from "@stoa/agent-core/controller";
import { explorerLocation } from "@stoa/agent-core/host-file-location";
import type { PaneLink } from "@stoa/agent-core/pane-model";
import type { WorkScreenTarget } from "@stoa/agent-core/services";
import {
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  mount,
  onCleanup,
  read,
  Show,
  untrack,
} from "@stoa/view";
import { AgentPane } from "@/agent/panels/agent-pane";
import { createToasts } from "@/agent/shell/toast";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { AlertTriangle, CircleAlert, RefreshCw } from "@/ui/icons";
import { recentlyUsedWindow } from "../access-activity";
import { openAgentSocket } from "../agent-direct";
import { ConversationCommandPane } from "../agent-pane-commands";
import { AgentPaneConnection } from "../agent-pane-connection";
import { api } from "../api";
import { registerPaneDaemon } from "../host-preview";
import { publishAgentTitle } from "../pane-titles";
import { recordTelemetry } from "../telemetry";
import { mutationActivity, tabRetention } from "../ui/app-context";
import { surfaceActive } from "../ui/surface";
import { PaneStateView } from "../workspace-shell/pane-state";

/** How a share link's guest page takes what a member's Pane does in its Workspace. */
export interface AgentSurfaceGuest {
  /** Where the guest fetches a download the Host prepared for its socket. */
  downloadUrl(sessionId: string): string;
  openSubagent(subagentId: string): Promise<void>;
  /** Opens the shared conversation a shared subagent belongs to. */
  openParent?(): Promise<void>;
  /** Forks beside the shared Pane through `fork`; `opened` then gets the fork's Pane. */
  forkAgent(fork: () => Promise<void>): Promise<void>;
  opened(paneId: string): void;
}

export interface AgentSurfaceProps {
  paneId: string;
  notificationCursor?: () => number | null | undefined;
  provider: string;
  daemonId?: MaybeAccessor<string | undefined>;
  /** This Pane is the focused Pane of its Tab; it takes the keyboard while shown. */
  focused?: MaybeAccessor<boolean>;
  /** The Stoa Host name, shown while the Pane connects. */
  hostName?: MaybeAccessor<string | undefined>;
  /** Show the conversation without its composer, prompts or fork. */
  readOnly?: boolean;
  /** The conversation is a share link's: Panes it would open, the guest opens elsewhere. */
  guest?: AgentSurfaceGuest;
  /** A subagent Pane shows this provider subagent of its parent, read-only. */
  subagentId?: string;
  /** The Root Agent Pane a subagent Pane's subagent belongs to. */
  parentPaneId?: string;
  onOpenChanges?: () => void;
  onOpenWorkScreen?: (target: WorkScreenTarget, cwd: string) => Promise<void>;
  /** Closes this Root Agent's Pane, as the agent's `/exit` asks. */
  onClose?: () => Promise<void>;
  /** Puts the draft in this Root Agent's Pane's place, as the agent's `/clear` asks. */
  onReplaceWithDraft?: (target: WorkScreenTarget, cwd: string) => Promise<void>;
  onCwdChange?: (cwd: string | null) => void;
  onTitleChange?: (title: string | null) => void;
  /** The harness's own session ID, which its CLI resumes; null until the harness assigns one. */
  onSessionIdChange?: (sessionId: string | null) => void;
  connectSocket?: typeof openAgentSocket;
  onConnectionChange?: (ready: boolean) => void;
}

export function AgentSurface(props: AgentSurfaceProps): Child {
  const { paneId, provider, guest, subagentId, parentPaneId } = props;
  const connectSocket = props.connectSocket ?? openAgentSocket;
  const conversation = new ConversationController(paneId, provider);
  const { model } = conversation;
  const mountedAt = performance.now();
  const active = surfaceActive();
  const mutations = mutationActivity();
  const toasts = createToasts();

  const hostName = computed(() => read(props.hostName));
  effect(() => {
    const label = hostName();
    untrack(() => conversation.setHostLabel(label));
    onCleanup(() => conversation.setHostLabel(undefined));
  });
  tabRetention(paneId, () => conversation.busy());

  // A hidden Pane keeps what it last showed of its channel and catches up when it is shown.
  let shownLink: PaneLink = model.link.peek();
  const link = computed(() => {
    if (active()) shownLink = model.link();
    return shownLink;
  });
  const metadata = computed(() => link().metadata);
  const cwd = computed(() => metadata().cwd ?? null);

  /** Errors of Stoa-owned actions appear as the Pane's toast. */
  const notify = (cause: unknown) => toasts.api.error(cause);

  const title = computed(() => model.agent(paneId)?.title ?? null);
  effect(() => {
    const current = title();
    untrack(() => {
      publishAgentTitle(paneId, current);
      props.onTitleChange?.(current);
    });
  });
  const sessionId = computed(() => model.agent(paneId)?.persistence?.sessionId ?? null);
  effect(() => {
    const current = sessionId();
    untrack(() => props.onSessionIdChange?.(current));
  });
  effect(() => {
    const directory = cwd();
    untrack(() => {
      props.onCwdChange?.(directory);
      // The Pane's working directory names the original agent's workspace.
      if (directory) conversation.setCwd(directory);
    });
  });

  const openFile = (
    path: string,
    options?: { lineStart?: number; lineEnd?: number; directory?: boolean },
  ) => {
    const directory = untrack(cwd);
    if (!props.onOpenWorkScreen || !directory) {
      notify(text("connection.workScreenUnavailable"));
      return;
    }
    if (options?.directory) {
      const destination = explorerLocation(directory, path);
      const target: WorkScreenTarget = destination.path
        ? { kind: "files", path: destination.path }
        : { kind: "files" };
      void props.onOpenWorkScreen(target, destination.cwd).catch(notify);
      return;
    }
    const target: WorkScreenTarget = {
      kind: "file",
      path,
      lineStart: options?.lineStart,
      lineEnd: options?.lineEnd,
    };
    void props.onOpenWorkScreen(target, directory).catch(notify);
  };
  /** The Pane an agent ID names: another Root Agent's Pane, or in a subagent Pane, whose agent
   * stands for its parent, the parent's Pane. */
  const agentPaneId = (agentId: string) =>
    subagentId && agentId === paneId ? (parentPaneId ?? null) : agentId;
  const canOpenAgent = (agentId: string) => {
    if (guest) return Boolean(subagentId && agentId === paneId && guest.openParent);
    const target = agentPaneId(agentId);
    return Boolean(target && mutations.hasAgentPane?.(target));
  };
  const openAgent = async (agentId: string) => {
    if (guest) {
      if (!canOpenAgent(agentId) || !guest.openParent)
        throw new Error(text("connection.agentNotShared"));
      await guest.openParent();
      return;
    }
    const target = agentPaneId(agentId);
    if (!target || !mutations.hasAgentPane?.(target))
      throw new Error(text("common.errors.agentPaneUnavailable"));
    await mutations.ensurePane(target);
    focusPane(target);
  };
  /** The Host opened a projection or fork Pane; focus it once its Workspace has it. */
  const focusOpenedPane = (opened: string) => {
    void mutations
      .ensurePane(opened)
      .then(() => focusPane(opened))
      .catch(notify);
  };

  // The channel exists from the start, so conversation calls made before it opens fail like calls
  // on a closed socket and a send waits for the first snapshot. Another Host gets a new channel.
  const openChannel = (daemonId: string | undefined) =>
    new AgentPaneConnection({
      paneId,
      daemonId,
      provider,
      conversation,
      connectSocket,
      mountedAt,
      connected: (ready) => props.onConnectionChange?.(ready),
      notify,
      opened: guest ? (opened: string) => guest.opened(opened) : focusOpenedPane,
      ...(guest
        ? { downloadUrl: (session: string) => guest.downloadUrl(session), reportsRequests: false }
        : {}),
    });
  let channel = openChannel(untrack(() => read(props.daemonId)));
  const directoryFor = (target: WorkScreenTarget) =>
    target.kind === "draft" ? (target.setup?.cwd ?? untrack(cwd)) : untrack(cwd);
  conversation.connect({
    call: (method, args) => channel.call(method, args),
    uploadFile: (input) => channel.uploadFile(input),
    openSubagent: (id) => (guest ? guest.openSubagent(id) : channel.openSubagent(id)),
    openAgent,
    canOpenAgent,
    forkAgent: (input) =>
      guest
        ? guest.forkAgent(() => channel.forkAgent({ ...input, placement: "beside" }))
        : channel.forkAgent(input),
    attachmentUrl: (id) => channel.attachmentUrl(id),
    downloadPath: (input) => channel.downloadPath(input),
    openScreen: async (target) => {
      const directory = directoryFor(target);
      if (!props.onOpenWorkScreen || !directory) throw new Error("Pane navigation unavailable");
      await props.onOpenWorkScreen(target, directory);
    },
    openChanges: props.onOpenChanges,
    closePane: props.onClose,
    replaceWithDraft:
      props.onReplaceWithDraft &&
      (async (target) => {
        const directory = target.setup?.cwd ?? untrack(cwd);
        if (!directory) throw new Error("Pane navigation unavailable");
        await props.onReplaceWithDraft?.(target, directory);
      }),
    openFile,
    notify,
  });
  // `connect` starts the session with its client; it is connected once the socket opens.
  conversation.setConnected(model.link.peek().open);
  const daemonId = computed(() => read(props.daemonId));
  if (!guest) {
    onCleanup(registerPaneDaemon(conversation.serverId, () => untrack(daemonId), props.paneId));
  }
  let first = true;
  effect(() => {
    const daemon = daemonId();
    if (!first) channel = untrack(() => openChannel(daemon));
    first = false;
    const current = channel;
    current.start();
    onCleanup(() => current.close());
  });
  // The controller goes before its channel closes, as the Pane goes.
  effect(() => onCleanup(() => conversation.dispose()));

  const runtime = computed(() => link().state);
  const open = computed(() => link().open);
  effect(() => {
    const tags = { provider, pane: paneId, state: runtime(), connected: open() };
    untrack(() => recordTelemetry("agent.state", { tags }));
  });

  const error = computed(() => link().error);
  // The reason in this page's language when it is the Host's sentence, else as the Host said it.
  const blockedReason = computed(() => {
    const { blockedReason: reason, blockedReasonText: said } = metadata();
    return reason ? agentText(said, reason) : reason;
  });
  const unavailable = computed(() => {
    const { everReady, state, error, errorCode } = link();
    if (everReady || state !== "unavailable" || !error) return null;
    return errorCode === "agent_host_update_required"
      ? "host-update-required"
      : errorCode === "agent_recovering"
        ? "recovering"
        : "unavailable";
  });
  const focused = () => read(props.focused) ?? true;
  let lastReceipt = 0;
  const looked = () => {
    const cursor = props.notificationCursor?.();
    if (!cursor || cursor <= lastReceipt) return;
    lastReceipt = cursor;
    void api.readNotifications(paneId, cursor).catch(() => {
      if (lastReceipt === cursor) lastReceipt = 0;
    });
  };
  const unread = () => {
    const cursor = props.notificationCursor?.();
    return Boolean(cursor && cursor > lastReceipt);
  };
  return (
    <div class="agent-surface relative flex min-h-0 min-w-0 w-full flex-1 flex-col bg-surface text-foreground">
      {/* The unavailable view covering the Pane says why on its own. */}
      <Show when={() => !unavailable() && Boolean(error() || blockedReason())}>
        <div class="flex shrink-0 flex-col gap-2 px-[var(--spacing-content-gutter)] pt-2 @max-[520px]:px-[var(--spacing-compact-gutter)]">
          <Show when={() => error() && error() !== blockedReason()}>
            <Alert class="mx-auto w-full max-w-[var(--container-composer)]">{error}</Alert>
          </Show>
          <Show when={blockedReason}>
            <div
              class="agent-provider-blocked mx-auto flex w-full max-w-[var(--container-composer)] items-center gap-2 rounded-xl bg-warning-surface px-3 py-3 text-meta text-foreground [&_svg]:shrink-0 [&_svg]:text-warning"
              role="status"
            >
              <AlertTriangle size={16} />
              <span>{blockedReason}</span>
            </div>
          </Show>
        </div>
      </Show>
      <div class="relative min-h-0 min-w-0 flex-1">
        <ConversationCommandPane.Provider value={paneId}>
          <AgentPane
            controller={conversation}
            target={() =>
              subagentId
                ? // The Daemon answers this Pane's subagent reads from the parent's provider.
                  { kind: "provider_subagent", parentAgentId: paneId, subagentId }
                : { kind: "agent", agentId: paneId }
            }
            looked={looked}
            canRead={recentlyUsedWindow}
            unread={unread}
            focused={focused}
            toasts={toasts}
            readOnly={props.readOnly}
            // The agent's own settings are the Host owner's, never a share link guest's.
            savesSettings={!guest}
          />
        </ConversationCommandPane.Provider>
        {() => {
          const kind = unavailable();
          if (!kind) return null;
          return untrack(() => (
            <Unavailable
              kind={kind}
              error={() => (kind === "recovering" ? (blockedReason() ?? error()) : error()) ?? ""}
            />
          ));
        }}
      </div>
    </div>
  );
}

function focusPane(paneId: string) {
  window.dispatchEvent(new CustomEvent("stoa-focus-pane", { detail: { paneId } }));
}

/** In the Pane's place while its agent cannot be shown, saying why. */
function Unavailable(props: {
  kind: "host-update-required" | "recovering" | "unavailable";
  error: () => string;
}): Child {
  const { kind } = props;
  const recovering = kind === "recovering";
  return (
    <PaneStateView
      agent
      tone={recovering ? "progress" : "warning"}
      icon={recovering ? RefreshCw : CircleAlert}
      spin={recovering}
      title={
        kind === "host-update-required"
          ? text("connection.unavailable.hostUpdateRequired")
          : recovering
            ? text("connection.unavailable.recovering")
            : text("connection.unavailable.failed")
      }
      description={props.error}
      role={recovering ? "status" : "alert"}
      data-agent-unavailable={kind}
    >
      {kind === "host-update-required" ? (
        <code class="mt-3 max-w-empty rounded-md bg-field px-3 py-1 font-mono text-code text-foreground select-text break-all">
          stoa daemon restart --agent-hosts
        </code>
      ) : null}
    </PaneStateView>
  );
}

/** Mounts an Agent Pane's surface into `container`; returns the function that takes it away. */
export function mountAgentPane(container: Element, props: AgentSurfaceProps): () => void {
  return mount(<AgentSurface {...props} />, container);
}
