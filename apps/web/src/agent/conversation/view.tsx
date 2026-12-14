/**
 * The conversation: its scrolling rows and turn footer, find, Scroll to bottom, and the dock
 * for prompts waiting above the Composer. A read-only conversation draws no prompts.
 */

import { createCallDisclosure } from "@stoa/agent-core/call-disclosure";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { conversationPages } from "@stoa/agent-core/conversation-backfill";
import type { AgentScreenAgent } from "@stoa/agent-core/conversation-state";
import type { PaneLinks } from "@stoa/agent-core/document-links";
import type { FileLocation } from "@stoa/agent-core/host-file-location";
import { text } from "@stoa/agent-core/i18n/text";
import type { TurnView } from "@stoa/agent-core/live-turn";
import type { PaneModel, PendingPermission } from "@stoa/agent-core/pane-model";
import { appSettings, readingWidth } from "@stoa/agent-core/pane-settings";
import type { ConversationEntry, ConversationList } from "@stoa/agent-core/stream-viewport";
import type { PendingMessageSubmission } from "@stoa/agent-core/submission-state";
import type { Toaster } from "@stoa/agent-core/toast";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { createMessageFolds } from "@stoa/agent-core/user-row-disclosure";
import { type Accessor, type Child, computed, onCleanup, Show, signal, untrack } from "@stoa/view";
import type { CommandHints } from "../panels/agent-commands";
import { PendingPromptDock } from "../prompts/pending-prompt-dock";
import type { RowHold } from "../stream/disclosure";
import { AssistantSelectionCopySurface } from "../stream/selection-copy-surface";
import { TurnFooter } from "../stream/turn-footer";
import { UsageWarningToast } from "../stream/usage-warning";
import { MessageFoldsContext } from "../stream/user-message";
import { CallSheets } from "../tool-calls/call-sheet-host";
import { CallDisclosures } from "../tool-calls/expansion";
import { CallSheetView, createCallSheet } from "../tool-calls/sheet";
import { ChatFind } from "./chat-find";
import { conversationActions } from "./conversation-actions";
import { TailButton } from "./tail-button";
import { type ConversationPages, conversationTimeline } from "./thread-render";
import { type RowContext, TRANSCRIPT_COLUMN, TranscriptRow } from "./transcript-row";
import { ConversationViewport, type ListedRow } from "./viewport";

export type { ConversationPages };

/** What the Pane around the conversation gives it. */
export interface ConversationPane {
  model: PaneModel | null;
  /** The Pane is a read-only share: nothing in it rewinds the agent. */
  sheet: boolean;
  /** The Pane's own toasts. */
  toast: Toaster | null;
  /** The agent's commands, which a link in an answer puts in the Composer. */
  commands: CommandHints | null;
  /** The Pane is shown. */
  shown: boolean;
  /** The Pane has the keyboard. */
  interactive: boolean;
}

export interface ConversationProps {
  agentId: string;
  serverId?: string;
  agent: AgentScreenAgent;
  /** The transcript's rows. */
  rows: StreamItem[];
  /** The rows still streaming; the Pane model's while shown unless given. */
  streaming?: StreamItem[];
  /** The questions and approvals waiting for an answer, of every agent in the Pane. */
  prompts: ReadonlyMap<string, PendingPermission>;
  /** Messages on their way to the Host. */
  sending?: readonly PendingMessageSubmission[];
  turn: TurnView;
  entry?: ConversationEntry | null;
  /** The Host's history is in; the list opens at its end once it is. */
  synced?: boolean;
  /** The first page is still being read: the list stays hidden until `firstPageShown`. */
  firstPageLoading?: boolean;
  firstPageShown?: boolean;
  /** Track floating over the bottom of the scrollable viewport, above the pending prompts. */
  tracks?: Child;
  focusComposer?(): void;
  toast?: Toaster | null;
  openFile?(location: FileLocation): void;
  readOnly?: boolean;
  /** Older pages the Pane gives; the agent's own history pages otherwise. */
  olderPages?: ConversationPages;
  pane: ConversationPane;
  /** Receives the conversation's list, once it is drawn. */
  handle?(handle: ConversationList): void;
  /** Reports whether the reader is near the end of the conversation. */
  onNearEnd?(near: boolean): void;
}

const noSubmissions: readonly PendingMessageSubmission[] = [];
const noPendingIds: ReadonlySet<string> = new Set();
const noWaiting: PendingPermission[] = [];

const sameAuxiliary = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

function EmptyConversation(): Child {
  return (
    <div class={`${TRANSCRIPT_COLUMN} grid flex-1 place-items-center py-12`}>
      <p class="text-center text-ui text-muted-foreground">{text("agentStream.empty")}</p>
    </div>
  );
}

export function Conversation(props: Accessor<ConversationProps>): Child {
  const pane = untrack(props).pane;
  const { model } = pane;
  const field = <T,>(read: (current: ConversationProps) => T) => computed(() => read(props()));
  const agentId = field((current) => current.agentId);
  const agent = field((current) => current.agent);
  const serverId = field((current) => current.serverId ?? current.agent.serverId);
  const shown = field((current) => current.pane.shown);
  const readOnly = field((current) => current.readOnly ?? false);
  const toast = field((current) => current.toast);
  const settings = appSettings().settings;
  const compact = computed(isNarrowWindow);

  let list: ConversationList | null = null;
  const actions = conversationActions({
    model,
    serverId,
    agentId,
    agent,
    shown,
    readOnly,
    toast,
    openFile: field((current) => current.openFile),
    viewport: () => list,
  });
  const ownPages = computed(() => {
    const pages = conversationPages(model, serverId(), agentId(), toast());
    return pages;
  });
  const pages = computed<ConversationPages>(() => {
    const given = props().olderPages;
    if (given) return given;
    const own = ownPages();
    return {
      hasOlder: own.hasOlder(),
      isLoadingOlder: own.isLoadingOlder(),
      progressKey: own.progressKey(),
      onLoadOlder: own.loadOlder,
    };
  });
  const timeline = conversationTimeline({
    tail: field((current) => current.rows),
    head: computed(() => props().streaming ?? actions.residentHead() ?? []),
    turn: field((current) => current.turn),
    shown,
    compact,
    display: computed(() => settings().chatDisplay),
    autoExpandReasoning: computed(() => settings().autoExpandReasoning),
    pages,
  });

  // Another agent starts with every call and message folded.
  const calls = computed(() => {
    agentId();
    return createCallDisclosure();
  });
  const folds = computed(() => {
    agentId();
    return createMessageFolds();
  });
  const sheet = createCallSheet();

  const submissions = field((current) => current.sending ?? noSubmissions);
  const pendingClientIds = computed(() => {
    const items = submissions();
    return items.length
      ? new Set(items.map((submission) => submission.clientMessageId))
      : noPendingIds;
  });
  // Where an answer's links lead, read as it is when a link is resolved or pressed.
  const answerLinks: PaneLinks = {
    scope: () => ({
      client: untrack(actions.client),
      serverId: untrack(serverId),
      workspaceRoot: untrack(actions.workspaceRoot),
      openFile: actions.openPath,
      toast: untrack(toast),
    }),
  };
  const commands = field((current) => current.pane.commands);
  // The message find selected, once find has drawn the conversation.
  let selectedMatch: Accessor<string | null> = () => null;
  const cwd = computed(() => agent().cwd);

  const context: RowContext = {
    agentId,
    serverId,
    cwd,
    workspaceRoot: actions.workspaceRoot,
    capabilities: computed(() => agent().capabilities),
    client: actions.client,
    model,
    readOnly: field((current) => current.pane.sheet),
    paneToast: pane.toast,
    pendingClientIds,
    autoExpandThoughts: computed(() => settings().autoExpandReasoning),
    links: answerLinks,
    commands,
    findMessageId: () => selectedMatch(),
    run: (id) => timeline.projection().groupsByHostId.get(id),
    openRuns: () => calls().openRuns(),
    toggleRun: (id, open) => untrack(calls).setRunOpen(id, open),
    toggleTurn: timeline.toggleTurn,
    openToolPath: actions.openToolPath,
    supportsTimelineCursor: actions.supportsCursor,
    forkTurn: actions.forkAnswer,
  };

  function row(listed: Accessor<ListedRow>): Child {
    const id = untrack(listed).row.id;
    const hold: RowHold = (apply, hint) => {
      if (list) list.holdRow(id, apply, hint?.triggerEdge ?? "top");
      else apply();
    };
    const placement = computed(() => {
      const { row: item, lane } = listed();
      return timeline.placement(item.id, lane === "live");
    });
    return (
      <TranscriptRow
        row={() => {
          const entry = listed();
          if (entry.lane !== "live") return entry.row;
          const item = timeline.liveItems()[entry.index];
          if (!item || item.id !== entry.row.id) throw new Error("Live row and layout disagree");
          return item;
        }}
        placement={placement}
        rail={() => {
          const place = placement();
          return place ? timeline.rail(place) : "none";
        }}
        context={context}
        hold={hold}
      />
    );
  }

  // Pending requests keep the order in which the Host reported them.
  const permissions = computed(() => {
    if (readOnly()) return noWaiting;
    const id = agentId();
    const prompts = props().prompts;
    if (prompts.size === 0) return noWaiting;
    const waiting: PendingPermission[] = [];
    for (const permission of prompts.values())
      if (permission.agentId === id) waiting.push(permission);
    return waiting.length ? waiting : noWaiting;
  });
  const hasFooter = computed(() => timeline.running() || timeline.footer() !== null);
  const auxiliaryState = computed(() => [timeline.footer(), timeline.running()], {
    equals: sameAuxiliary,
  });
  const auxiliary = (
    <Show when={hasFooter}>
      {(_footer: Accessor<boolean>) =>
        TurnFooter(() => ({
          host: timeline.footer(),
          running: timeline.running(),
          since: timeline.since(),
          retry: actions.retry(),
          status: actions.wait(),
          supportsTimelineCursor: actions.supportsCursor(),
          onForkAssistantTurn: actions.forkAnswer(),
          onForkTail: actions.forkTail(),
          onForkInFlightTurn: actions.forkActive(),
        }))
      }
    </Show>
  );

  // Whether the reader is near the end; another agent starts there.
  const nearEnd = computed(() => {
    agentId();
    return signal(true);
  });
  const tailOffered = computed(() => actions.behind() || !nearEnd()());
  const route = field((current) => current.entry ?? null);
  const trackInset = signal(0);
  const tracks = untrack(props).tracks;

  return [
    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <ChatFind
        agentId={agentId}
        serverId={serverId}
        epoch={actions.epoch}
        items={timeline.findItems}
        model={model}
        shown={shown}
        interactive={field((current) => current.pane.interactive)}
        viewport={() => list}
        showHeld={(id) => timeline.reveal(id)}
        isMessageShown={(id) => timeline.isMessageShown(id)}
      >
        {(selected) => {
          selectedMatch = selected;
          return (
            <CallSheets.Provider value={sheet}>
              <AssistantSelectionCopySurface>
                <CallDisclosures.Provider value={calls}>
                  <MessageFoldsContext.Provider value={folds}>
                    <ConversationViewport
                      agentId={agentId}
                      lanes={timeline.lanes}
                      row={row}
                      auxiliary={auxiliary}
                      auxiliaryState={auxiliaryState}
                      hasAuxiliary={hasFooter}
                      empty={() => (permissions().length ? null : <EmptyConversation />)}
                      replacements={() => timeline.projection().readingRowReplacements}
                      route={route}
                      authoritative={field((current) => current.synced ?? true)}
                      initiallyLoading={untrack(props).firstPageLoading === true}
                      revealInitialHistory={field((current) => current.firstPageShown)}
                      hasOlder={timeline.paging.hasOlder}
                      loadingOlder={timeline.paging.loading}
                      olderProgress={timeline.paging.progress}
                      loadOlder={() => timeline.paging.loadOlder()}
                      nearEnd={(near) => {
                        untrack(nearEnd).set(near);
                        untrack(props).onNearEnd?.(near);
                      }}
                      compact={compact}
                      maxWidth={computed(() => readingWidth(settings()))}
                      findMessageId={selected}
                      shown={shown}
                      streaming={timeline.running}
                      bottomInset={trackInset}
                      handle={(handle) => {
                        list = handle;
                        untrack(props).handle?.(handle);
                      }}
                    />
                  </MessageFoldsContext.Provider>
                </CallDisclosures.Provider>
                {UsageWarningToast(() => ({
                  warning: actions.usage(),
                  toast: toast(),
                  enabled: !readOnly(),
                }))}
              </AssistantSelectionCopySurface>
              <CallSheetView sheet={sheet} />
            </CallSheets.Provider>
          );
        }}
      </ChatFind>
      <div class="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col">
        <TailButton
          offered={tailOffered}
          aboveTrack={() => trackInset() > 0}
          jump={() => void actions.jumpToEnd()}
        />
        {tracks ? (
          <div
            ref={(element: HTMLDivElement) => {
              const measure = () =>
                trackInset.set(Math.ceil(element.getBoundingClientRect().height));
              measure();
              if (typeof ResizeObserver !== "undefined") {
                const observer = new ResizeObserver(measure);
                observer.observe(element);
                onCleanup(() => observer.disconnect());
              }
            }}
            class="pointer-events-none"
          >
            {tracks}
          </div>
        ) : null}
      </div>
    </div>,
    PendingPromptDock(() => ({
      permissions: permissions(),
      client: actions.client(),
      cwd: cwd(),
      links: answerLinks,
      compact: compact(),
      focusComposer: props().focusComposer,
    })),
  ];
}
