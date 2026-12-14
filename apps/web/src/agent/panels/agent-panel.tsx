/**
 * The conversation panel of an Agent Pane, or of a draft until its first prompt creates the agent:
 * the conversation over the Composer (or, without one, the agent's facts above and its parent or
 * archive callout below), its Composer track, files dropped on it, the Pane's
 * catching-up and reconnecting status, and the covers while its history first comes in or the
 * agent is being archived. Looking at the Pane clears the agent's unread notice.
 */

import { publishAfterFrame } from "@stoa/agent-core/after-frame";
import { isArchivingAgent } from "@stoa/agent-core/archive-agent";
import { PaneConnectionError } from "@stoa/agent-core/client";
import { paneDraft } from "@stoa/agent-core/composer-draft";
import {
  type AgentScreenAgent,
  type ConversationSync,
  followConversationState,
} from "@stoa/agent-core/conversation-state";
import { createAttempt } from "@stoa/agent-core/create-agent";
import { appActivelyVisible } from "@stoa/agent-core/document-focus";
import { composerDraftKey } from "@stoa/agent-core/draft-key";
import { resolveDraftWorkingDirectory } from "@stoa/agent-core/draft-provider";
import { type DraftPane, draftPreview } from "@stoa/agent-core/draft-transcript";
import { text } from "@stoa/agent-core/i18n/text";
import {
  isPaneInteractionKey,
  type NoticeView,
  noticeReader,
} from "@stoa/agent-core/pane-attention";
import type { PaneModel, PendingPermission } from "@stoa/agent-core/pane-model";
import type { PaneTarget } from "@stoa/agent-core/pane-target";
import { agentFactsLine } from "@stoa/agent-core/panels/agent-facts-line";
import type { ConversationList } from "@stoa/agent-core/stream-viewport";
import { unrecordedPrompts } from "@stoa/agent-core/submission-state";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { ComposerDock } from "../composer/dock";
import { PaneComposer } from "../composer/editing-session";
import { createFileDropZone, FileDropBackdrop, FileDropContext } from "../composer/file-drop";
import { Conversation, type ConversationProps } from "../conversation/view";
import { LoadingSpinner } from "../display/loading-spinner";
import type { Toasts } from "../shell/toast";
import { AgentTracks } from "../tracks/agent-tracks";
import { agentCommandHints, type CommandHints } from "./agent-commands";
import { ConversationComposer } from "./conversation-composer";
import { type PaneScope, paneScope } from "./pane-context";
import { PaneSubtitle } from "./pane-subtitle";
import { conversationEntry, panelReplica, promptHandoff, type RouteAnchor } from "./panel-replica";
import { createComposerRestore, RewindRestore } from "./rewind-restore";
import { TimelineSyncStatus } from "./sync-status";

type Target = Extract<PaneTarget, { kind: "agent" | "draft" }>;

/** The panel for the Pane's agent or draft; another agent or draft draws a panel afresh. */
export function AgentConversationPanel(props: {
  toasts: Toasts;
  looked?: () => void;
  canRead?: () => boolean;
  unread?: () => boolean;
}): Child {
  const pane = paneScope();
  const identity = computed(() => {
    const target = pane.target();
    if (target.kind === "agent") return `agent:${target.agentId}`;
    if (target.kind === "draft") return `draft:${target.draftId}`;
    throw new Error("AgentConversationPanel requires an agent or draft target");
  });
  return () => {
    identity();
    return untrack(() => (
      <ConversationPane
        toasts={props.toasts}
        looked={props.looked}
        canRead={props.canRead}
        unread={props.unread}
        target={pane.target() as Target}
      />
    ));
  };
}

function ConversationPane(props: {
  toasts: Toasts;
  target: Target;
  looked?: () => void;
  canRead?: () => boolean;
  unread?: () => boolean;
}): Child {
  const { target, toasts } = props;
  const pane = paneScope();
  const { model, shown } = pane;
  const focused = pane.interactive;
  const serverId = pane.serverId.trim();
  const agentId = target.kind === "agent" ? target.agentId.trim() || undefined : undefined;
  const id = agentId ?? pane.tabId;
  const hostId = serverId || pane.serverId;
  const connected = computed(() => model.client() !== null);
  const replica = panelReplica(model, () => agentId);
  const authoritative = computed(() => replica().history === "synced");
  const handoff = promptHandoff(serverId, () => agentId, authoritative);
  const pendingAgent = computed<AgentScreenAgent | undefined>(() => {
    if (!handoff() || !agentId) return;
    const snapshot = replica().agent;
    return {
      id: agentId,
      serverId,
      cwd: snapshot?.cwd ?? ".",
      projectPlacement: snapshot?.projectPlacement ?? null,
      status: "running",
    };
  });
  const address = `${serverId}:${agentId ?? ""}`;
  const state = followConversationState(
    () => address,
    () => {
      const { agent, archivedAt, history } = replica();
      return {
        agent,
        pendingAgent: pendingAgent(),
        archived: archivedAt !== null,
        history,
        connected: connected(),
        visible: shown(),
      };
    },
  );
  const agent = computed(() => state().agent);
  const sync = computed(() => state().sync, { equals: sameSync });
  const route = conversationEntry(
    () => (agentId ? address : null),
    authoritative,
    () => agent()?.id,
  );
  const draft: DraftPane | null =
    target.kind === "draft"
      ? {
          tabId: pane.tabId,
          workspaceId: pane.workspaceId,
          draftId: target.draftId,
          setup: target.setup,
        }
      : null;

  const atEnd = signal(true);
  const attention = conversationAttention({
    model,
    looked: props.looked,
    canRead: props.canRead,
    unread: props.unread,
    id: agentId,
    synced: authoritative,
    focused,
    atEnd,
    notice: computed(() => replica().needsAttention),
    reason: computed(() => replica().attentionReason),
    report: toasts.api.error,
  });
  const archiving = computed(() => (agentId ? isArchivingAgent({ serverId, agentId }) : false));
  const editor = new PaneComposer();
  const savedInput = paneDraft(composerDraftKey({ serverId: hostId, agentId: id }));
  onCleanup(savedInput.attach());
  let list: ConversationList | null = null;
  const holdBottom = () => {
    if (agentId) list?.keepEnd();
  };
  const jumpAfterSend = () => {
    if (agentId) list?.scrollToBottom("message-sent");
  };

  const mode = computed(() => {
    if (target.kind === "agent" && (!serverId || (!connected() && !replica().cached)))
      return "connecting";
    if (!draft && !agent()) return "loading";
    return "ready";
  });
  return () => {
    const current = mode();
    return untrack(() => {
      if (current === "connecting")
        return (
          <ConversationLoading
            host={() =>
              model.hostLabel() ?? (serverId ? "Host" : text("agentPanel.unavailable.selectedHost"))
            }
          />
        );
      if (current === "loading") return <ConversationLoading />;
      const composing = Boolean(draft) || pane.host !== "sheet";
      const active = computed(() => !replica().archivedAt && !archiving());
      const commands = agentCommandHints({
        model,
        serverId: hostId,
        agentId: id,
        session: editor,
        enabled: () => composing && active() && !draft,
        shown,
      });
      const restore = createComposerRestore(() => ({
        scope: address,
        readEditorText: editor.fieldText,
        textSource: savedInput.text,
        setText: savedInput.replaceText,
        onRewindComplete: () => list?.scrollToBottom("rewind"),
      }));
      const zone = createFileDropZone();
      const catchingUp = computed(() => {
        const current = sync();
        return current?.status === "catching_up" && current.ui === "overlay";
      });
      return (
        <RewindRestore.Provider value={restore}>
          <div class="relative isolate flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
            <FileDropContext.Provider value={zone}>
              <div
                onPointerDownCapture={attention.interact}
                onKeyDownCapture={(event) => {
                  if (isPaneInteractionKey(event)) attention.interact();
                }}
                onWheelCapture={(event) => {
                  if (event.deltaY >= 0) attention.interact();
                }}
                ref={(element) => onCleanup(zone.attach(element as HTMLElement, archiving))}
                class="relative z-0 flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
              >
                <ComposerDock
                  fullscreen={editor.fullscreen}
                  conversation={
                    <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden select-none">
                      <div class="relative flex min-h-0 flex-1 flex-col">
                        {composing ? null : <AgentFacts model={model} agentId={id} />}
                        <ThreadTimeline
                          pane={pane}
                          serverId={hostId}
                          agentId={id}
                          agent={agent}
                          draft={draft}
                          route={route}
                          history={computed(() => replica().history)}
                          focusComposer={editor.focusField}
                          tracks={
                            draft ? null : (
                              <Show when={active}>
                                {(_active: Accessor<boolean>) =>
                                  AgentTracks(() => ({
                                    model,
                                    serverId: hostId,
                                    agentId: id,
                                    composing,
                                  }))
                                }
                              </Show>
                            )
                          }
                          toast={toasts}
                          commands={commands}
                          onNearEnd={atEnd.set}
                          handle={(handle) => {
                            list = handle;
                          }}
                        />
                      </div>
                    </div>
                  }
                  editor={
                    <ConversationComposer
                      hostId={hostId}
                      id={id}
                      draft={draft}
                      sheet={!composing}
                      archived={computed(() => Boolean(replica().archivedAt))}
                      archiving={archiving}
                      cwd={computed(() => replica().agent?.cwd ?? "")}
                      editor={editor}
                      savedInput={savedInput}
                      focused={focused}
                      clearNotice={attention.send}
                      resized={holdBottom}
                      sent={jumpAfterSend}
                    />
                  }
                  overlays={[
                    <Show when={catchingUp}>
                      <BusyCover testId="agent-history-overlay" />
                    </Show>,
                    <TimelineSyncStatus sync={() => (shown() ? sync() : null)} toasts={toasts} />,
                  ]}
                />
                <FileDropBackdrop zone={zone} />
              </div>
            </FileDropContext.Provider>
            <Show when={archiving}>
              <BusyCover testId="agent-archiving-overlay" archival />
            </Show>
          </div>
        </RewindRestore.Provider>
      );
    });
  };
}

const sameSync = (a: ConversationSync | null, b: ConversationSync | null) =>
  a === b ||
  Boolean(
    a &&
      b &&
      a.status === b.status &&
      (a.status !== "catching_up" || (b.status === "catching_up" && a.ui === b.ui)),
  );

/**
 * Clears the agent's unread notice once the person looks at its conversation: the Pane has the
 * keyboard while the app is in front, and the history is in. A notice that asks for an answer
 * stays. Returns what the conversation calls when it is pressed, which counts as looking again.
 */
function conversationAttention(input: {
  looked?: () => void;
  canRead?: () => boolean;
  unread?: () => boolean;
  model: PaneModel;
  id: string | undefined;
  synced: Accessor<boolean>;
  focused: Accessor<boolean>;
  atEnd: Accessor<boolean>;
  notice: Accessor<boolean>;
  reason: Accessor<"finished" | "response" | "error" | "permission" | null>;
  report(cause: unknown): void;
}) {
  const { model, id } = input;
  const reader = noticeReader({
    canRead: input.canRead,
    looked: input.looked,
    async clear() {
      const client = untrack(model.client);
      if (id && client) await client.clearAgentAttention(id);
    },
    onError(error) {
      if (error instanceof PaneConnectionError && error.code === "DAEMON_CONNECTION_LOST") return;
      input.report(error);
    },
  });
  const ready = computed(() => Boolean(model.client() && id && input.synced()));
  // The reader sees the Pane as it is drawn: one frame's state, so a notice the Host raises
  // as the Pane's history comes in is read with it.
  const drawn = publishAfterFrame<NoticeView>((view) => reader.update(view));
  if (id) {
    const onExternalRead = (event: Event) => {
      const detail = (event as CustomEvent<{ paneId?: string; read?: boolean }>).detail;
      if (detail?.paneId !== id) return;
      drawn.flush();
      if (detail.read === false) reader.cancelPending();
      else reader.clearNotice();
    };
    window.addEventListener("stoa-agent-read", onExternalRead);
    onCleanup(() => window.removeEventListener("stoa-agent-read", onExternalRead));
  }
  onCleanup(() => {
    drawn.cancel();
    reader.dispose();
  });
  effect(() => {
    drawn.stage({
      windowActive: appActivelyVisible(),
      paneFocused: input.focused(),
      ready: ready(),
      atEnd: input.atEnd(),
      notice: input.notice(),
      unread: input.unread?.() ?? false,
      reason: input.reason(),
    });
  });
  return {
    interact() {
      drawn.flush();
      reader.interact();
    },
    send() {
      drawn.flush();
      reader.send();
    },
  };
}

function ConversationLoading(props: { host?: Accessor<string> }): Child {
  return (
    <div
      data-testid={props.host ? undefined : "agent-loading"}
      class="flex min-h-0 flex-1 flex-col items-center justify-center bg-surface px-6 text-muted-foreground"
    >
      <LoadingSpinner size="large" color="currentColor" />
      {props.host ? (
        <div class="mt-3 text-center text-ui">
          <p>
            {() => text("agentPanel.unavailable.connecting", { serverLabel: props.host?.() ?? "" })}
          </p>
          <p class="mt-2">{text("agentPanel.unavailable.showWhenOnline")}</p>
        </div>
      ) : null}
    </div>
  );
}

function BusyCover(props: { testId: string; archival?: boolean }): Child {
  const archival = props.archival === true;
  return (
    <div
      data-testid={props.testId}
      class={
        archival
          ? "absolute inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/86 px-8 text-center text-foreground"
          : "absolute inset-0 z-40 grid place-items-center bg-surface text-muted-foreground"
      }
    >
      <LoadingSpinner size="large" color="currentColor" />
      {archival
        ? [
            <p class="text-ui font-semibold">{text("agentPanel.states.archivingTitle")}</p>,
            <p class="text-ui text-muted-foreground">
              {text("agentPanel.states.archivingSubtitle")}
            </p>,
          ]
        : null}
    </div>
  );
}

function AgentFacts(props: { model: PaneModel; agentId: string }): Child {
  const pane = paneScope();
  const facts = agentFactsLine(props.model, () => props.agentId, pane.shown);
  return (
    <Show when={facts}>
      {(line: Accessor<string>) => <PaneSubtitle text={line} testID="agent-pane-subtitle" />}
    </Show>
  );
}

const noPermissions: ReadonlyMap<string, PendingPermission> = new Map();

/**
 * Holds what `read` gives while the Pane is hidden: a hidden conversation draws nothing new and
 * takes up the newest values once shown again, so it comes back as it was left.
 */
function whileShown<T>(shown: Accessor<boolean>, read: () => T): Accessor<T> {
  let kept: { value: T } | undefined;
  return computed(() => {
    if (shown() || !kept) kept = { value: read() };
    return kept.value;
  });
}

/**
 * The conversation of the Pane's agent, or the draft's while its first prompt becomes an agent.
 * Its track, when present, floats over the bottom of the scrolling viewport.
 */
function ThreadTimeline(props: {
  pane: PaneScope;
  serverId: string;
  agentId: string;
  agent: Accessor<AgentScreenAgent | null>;
  draft: DraftPane | null;
  route: Accessor<RouteAnchor>;
  history: Accessor<"cold" | "painted" | "synced">;
  tracks: Child;
  focusComposer(): void;
  toast: Toasts;
  commands: Accessor<CommandHints | null>;
  onNearEnd?(near: boolean): void;
  handle(handle: ConversationList): void;
}): Child {
  const { pane, serverId, agentId, draft } = props;
  const conversation = pane.model.conversation(agentId);
  const preview = computed(() => {
    if (!draft) return null;
    const cwd = resolveDraftWorkingDirectory({
      workspaceDirectory: pane.workspaceDirectory || null,
      initialSetup: draft.setup ?? null,
    });
    return draftPreview(createAttempt(draft.draftId), { serverId, tabId: draft.tabId, cwd });
  });
  const displayed = computed(() => preview()?.agent ?? props.agent());
  const turn = computed(
    () => {
      const { running, stopping, turnId, startedAt } = conversation.turn();
      return { running, stopping, turnId, startedAt };
    },
    {
      equals: (a, b) =>
        a.running === b.running &&
        a.stopping === b.stopping &&
        a.turnId === b.turnId &&
        a.startedAt?.getTime() === b.startedAt?.getTime(),
    },
  );
  const sending = computed(() => unrecordedPrompts(conversation.submissions()));
  const readOnly = pane.host === "sheet";
  // What the conversation draws; held while the Pane is hidden, as a frozen Pane was.
  const content = whileShown(pane.shown, () => {
    const agent = displayed();
    if (!agent) return null;
    const provisional = preview();
    const route = props.route();
    const loaded = props.history() === "painted";
    return {
      agentId: agent.id,
      serverId,
      agent,
      rows: provisional?.rows ?? conversation.tail(),
      prompts: provisional ? noPermissions : conversation.permissions(),
      sending: provisional?.sending ?? sending(),
      turn: provisional?.turn ?? turn(),
      entry: provisional ? undefined : route,
      synced: provisional ? undefined : props.history() === "synced",
      firstPageLoading: provisional ? undefined : route?.reason === "initial-entry" && !loaded,
      firstPageShown: provisional ? undefined : loaded,
      toast: props.toast.api,
      openFile: pane.openFileInWorkspace,
      readOnly: !provisional && readOnly,
      commands: props.commands(),
    };
  });
  const conversationProps = computed<ConversationProps | null>(() => {
    const drawn = content();
    if (!drawn) return null;
    const { commands, ...rest } = drawn;
    return {
      ...rest,
      tracks: props.tracks,
      focusComposer: props.focusComposer,
      handle: props.handle,
      onNearEnd: props.onNearEnd,
      pane: {
        model: pane.model,
        sheet: readOnly,
        toast: pane.toast,
        commands,
        shown: pane.shown(),
        interactive: pane.interactive(),
      },
    };
  });
  return (
    <Show when={() => conversationProps() !== null}>
      {(_drawn: Accessor<boolean>) => {
        // The last props stand while the conversation goes, so none of it reads a missing agent.
        let last = untrack(conversationProps) as ConversationProps;
        return Conversation(() => {
          last = conversationProps() ?? last;
          return last;
        });
      }}
    </Show>
  );
}
