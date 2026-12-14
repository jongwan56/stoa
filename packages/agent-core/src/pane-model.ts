/**
 * One Pane's state: its client, what its Host reported about the agent, the conversation's rows and
 * where they sit in the agent's record, the prompts on their way and the ones queued behind the
 * running turn. Each Pane mount makes its own and disposes it with the Pane, so nothing a Pane held
 * outlives it.
 *
 * Everything here is a signal: a screen reads what it shows and redraws when that changes. The
 * Pane's controller is the writer; screens write only what the user does (queued prompts, older
 * pages loading, a prompt being sent).
 */

import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { NO_TURN, type TurnView, turnView } from "@stoa/agent-core/live-turn";
import type { Agent } from "@stoa/agent-core/pane-snapshot";
import type { PromptQueue, PromptSubmissions, QueuedPrompt } from "@stoa/agent-core/prompt-actions";
import type { AgentServices } from "@stoa/agent-core/services";
import {
  hasUnrecordedPrompt,
  promptAccepted,
  promptRefused,
  promptSent,
  promptsRecorded,
  type SentPrompt,
} from "@stoa/agent-core/submission-state";
import {
  appendSubmittedUserMessage,
  handoffCreatedAgentUserMessageToStream,
  removeSubmittedUserMessage,
  type StreamItem,
  type TodoEntry,
  type UserMessageItem,
} from "@stoa/agent-core/transcript";
import type { AgentPermissionRequest, AgentText } from "@stoa/agent-protocol/agent-types";
import type { HostBackgroundTask } from "@stoa/agent-protocol/host-wire";
import {
  type Accessor,
  batch,
  computed,
  onCleanup,
  root,
  type Signal,
  signal,
} from "@stoa/view/reactive";
import equal from "fast-deep-equal";

/** A question or approval the agent waits on, keyed as `promptKey` names it. */
export type PendingPermission = { key: string; agentId: string; request: AgentPermissionRequest };

/** The span of the agent's record the Pane holds, by sequence number, in one record epoch. */
export interface TimelineRange {
  epoch: string;
  startSeq: number;
  endSeq: number;
  retainedRanges?: { startSeq: number; endSeq: number; hasOlder?: boolean }[];
}

/** Whether the agent's record holds rows past the ones the Pane has, on one side. */
type More = "available" | "none";

/**
 * What the conversation can show: nothing yet (`cold`), rows kept from before the Host answered
 * (`painted`), or the Host's own page of the record (`synced`) with whether more lies either side.
 */
export type TimelineView =
  | { status: "cold" }
  | { status: "painted"; items: StreamItem[] }
  | {
      status: "synced";
      items: StreamItem[];
      range: TimelineRange | null;
      older: More;
      newer: More;
    };

/** A value a screen reads, subscribing, or peeks at without subscribing. */
export type Readable<T> = Accessor<T> & { peek(): T };

/** Features the Pane's Host offers, by name. */
export type HostFeatures = Readonly<Record<string, boolean | undefined>>;

/** The agent runtime's state as its Host reports it. */
export type RuntimeState =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "recovering"
  | "unavailable";

/** What the Host reports about the runtime besides its state. */
export interface RuntimeMetadata {
  /** The Host provider ID, such as `claude`, `codex` or an ACP agent's ID. */
  provider?: string;
  cwd?: string | null;
  /** Why the Pane cannot take input now, shown above its conversation, in the Host's language. */
  blockedReason?: string | null;
  /** The Host sentence `blockedReason` is, which this page says in its own language
   * (`agentText()`). */
  blockedReasonText?: AgentText | null;
  [field: string]: unknown;
}

/** How the Pane's channel to its Host stands, as the Pane's connection reports it. */
export interface PaneLink {
  /** The Pane's socket is open. */
  open: boolean;
  /** The open channel has the Host's snapshot, which the Pane's input waits for. */
  ready: boolean;
  /** A snapshot arrived at some point since the Pane mounted. */
  everReady: boolean;
  state: RuntimeState;
  metadata: RuntimeMetadata;
  /** Why the Pane cannot show its agent or lost it, and the Host's code for it. */
  error: string | null;
  errorCode: string | null;
}

/** A change to the rows a live event, a sent prompt or a page brought. Absent fields stay. */
export interface StreamChanges {
  tail?: StreamItem[];
  head?: StreamItem[];
  /** Prompts of this Pane the agent's record now shows. */
  acknowledgedClientMessageIds?: readonly string[];
  /** The agent's task list as it stands now. */
  taskSnapshot?: TodoEntry[];
}

/** A page of the agent's record the Host returned. */
export interface TimelinePage {
  items: StreamItem[];
  head: StreamItem[];
  range: TimelineRange | null;
  /** `unchanged` keeps what an earlier page said. */
  older: More | "unchanged";
  newer: boolean;
  /** The page brings the conversation level with the agent's record. */
  synchronized: boolean;
  acknowledgedClientMessageIds: readonly string[];
}

/** One agent's conversation inside a Pane. */
export interface AgentConversation {
  readonly agentId: string;
  /** Rows of the record the Pane holds, oldest first. */
  readonly tail: Readable<StreamItem[]>;
  /** Rows the live stream is still writing, after the tail. */
  readonly head: Readable<StreamItem[]>;
  readonly tasks: Readable<TodoEntry[]>;
  readonly submissions: Readable<readonly SentPrompt[]>;
  readonly range: Readable<TimelineRange | null>;
  readonly hasNewer: Readable<boolean>;
  /** An older page is on its way. */
  readonly loadingOlder: Signal<boolean>;
  readonly timeline: Readable<TimelineView>;
  /** Whether a turn runs, counting a prompt still on its way as one. */
  readonly turn: Readable<TurnView>;
  /** Texts the user sent, newest first, without repeats in a row, for the Composer's recall. */
  readonly sentMessages: Readable<string[]>;
  readonly permissions: Readable<ReadonlyMap<string, PendingPermission>>;
  readonly queued: Readable<readonly QueuedPrompt[]>;
  applyStream(changes: StreamChanges): void;
  applyPage(page: TimelinePage): void;
  setRange(range: TimelineRange | null): void;
}

export interface PaneModel {
  /** The Pane's connection, `stoa:<Pane view id>`. */
  readonly serverId: string;
  /** The Pane's client while its socket is open, otherwise null. */
  readonly client: Readable<StoaDaemonClient | null>;
  /** What the Host offers; null until the Pane first connects. */
  readonly features: Readable<HostFeatures | null>;
  /** The Stoa Host's name, which the conversation shows while it connects. */
  readonly hostLabel: Signal<string | undefined>;
  /** The Pane's channel to its Host. */
  readonly link: Readable<PaneLink>;
  /** Background work the Agent Host reports for this Pane's session. */
  readonly backgroundTasks: Readable<readonly HostBackgroundTask[]>;
  /** What the Pane asks of Stoa, while its conversation is connected; otherwise null. */
  readonly services: Readable<AgentServices | null>;
  readonly agents: Readable<ReadonlyMap<string, Agent>>;
  readonly permissions: Readable<ReadonlyMap<string, PendingPermission>>;
  /** The Composer's prompts waiting for the running turn, by agent. */
  readonly queues: Readable<ReadonlyMap<string, QueuedPrompt[]>>;
  readonly queue: PromptQueue;
  /** Records each prompt the Composer sends until the Host and the agent's record have it. */
  readonly submissions: PromptSubmissions;
  agent(agentId: string): Agent | undefined;
  conversation(agentId: string): AgentConversation;
  setClient(client: StoaDaemonClient | null): void;
  /** Changes what the Pane knows of its channel; absent fields stay. */
  setLink(change: Partial<PaneLink>): void;
  setBackgroundTasks(tasks: readonly HostBackgroundTask[]): void;
  setServices(services: AgentServices | null): void;
  setFeatures(features: HostFeatures): void;
  setAgents(agents: ReadonlyMap<string, Agent>): void;
  /** Changes one agent the Pane knows, or adds it. */
  putAgent(agentId: string, change: (current: Agent | undefined) => Agent | undefined): void;
  setPermissions(permissions: ReadonlyMap<string, PendingPermission>): void;
  /**
   * A new agent's first prompt, sent from this Pane's draft, for the Pane that shows the agent: it
   * joins that agent's conversation there at once, with the draft's wording and attachments, and
   * the Host's copy merges into it when the agent's record arrives.
   */
  handOffFirstPrompt(agentId: string, message: UserMessageItem): void;
  /** Every list of rows the Pane holds, for the memory inventory and attachment cleanup. */
  heldRows(): StreamItem[][];
  /** Lets go of everything the Pane held. */
  dispose(): void;
}

const noRows: StreamItem[] = [];
const noTasks: TodoEntry[] = [];
const noSubmissions: readonly SentPrompt[] = [];
const noPermissions: ReadonlyMap<string, PendingPermission> = new Map();
const noQueue: QueuedPrompt[] = [];
const cold: TimelineView = { status: "cold" };
const unlinked: PaneLink = {
  open: false,
  ready: false,
  everReady: false,
  state: "recovering",
  metadata: { provider: "" },
  error: null,
  errorCode: null,
};

const live = new Set<PaneModel>();

/** Takes a handed-off first prompt into a Pane's conversation of the agent, if it has one open. */
type Receiver = (agentId: string, message: UserMessageItem) => boolean;
const receivers = new Map<PaneModel, Receiver>();

/** First prompts handed off before a Pane showed their agent, by agent id. */
const handedOff = new Map<string, { message: UserMessageItem; from: PaneModel }>();

/** The Pane models mounted now. */
export function livePaneModels(): Iterable<PaneModel> {
  return live;
}

function latestTasks(rows: readonly StreamItem[]): TodoEntry[] | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row?.kind === "todo_list") return row.items;
  }
}

export function createPaneModel(serverId: string): PaneModel {
  return root((disposeRoot) => {
    const client = signal<StoaDaemonClient | null>(null);
    const features = signal<HostFeatures | null>(null, { equals: equal });
    const hostLabel = signal<string | undefined>(undefined);
    const link = signal(unlinked);
    const backgroundTasks = signal<readonly HostBackgroundTask[]>([], { equals: equal });
    const services = signal<AgentServices | null>(null);
    const agents = signal<ReadonlyMap<string, Agent>>(new Map());
    const permissions = signal<ReadonlyMap<string, PendingPermission>>(noPermissions);
    const queues = signal<ReadonlyMap<string, QueuedPrompt[]>>(new Map());
    const conversations = new Map<string, Conversation>();

    interface Conversation extends AgentConversation {
      submit(message: UserMessageItem): void;
      accept(clientMessageId: string): void;
      reject(clientMessageId: string): ReturnType<PromptSubmissions["reject"]>;
      handoff(message: UserMessageItem): boolean;
      clear(): void;
    }

    function open(agentId: string): Conversation {
      const tail = signal(noRows);
      const head = signal(noRows);
      const tasks = signal(noTasks, { equals: equal });
      const submissions = signal(noSubmissions);
      const range = signal<TimelineRange | null>(null);
      const hasOlder = signal(false);
      const hasNewer = signal(false);
      const loadingOlder = signal(false);
      const synced = signal(false);

      const lanes = () => ({ tail: tail.peek(), head: head.peek() });
      const setSubmissions = (next: readonly SentPrompt[]) =>
        submissions.set(next.length ? next : noSubmissions);
      function applyStream(changes: StreamChanges) {
        batch(() => {
          if (changes.tail) tail.set(changes.tail);
          if (changes.head) head.set(changes.head.length ? changes.head : noRows);
          if (changes.acknowledgedClientMessageIds?.length)
            setSubmissions(
              promptsRecorded(submissions.peek(), changes.acknowledgedClientMessageIds),
            );
          if (changes.taskSnapshot)
            tasks.set(changes.taskSnapshot.length ? changes.taskSnapshot : noTasks);
        });
      }

      const turn = computed(
        () => turnView(agents().get(agentId)?.turn ?? NO_TURN, hasUnrecordedPrompt(submissions())),
        {
          equals: (a, b) =>
            a.running === b.running &&
            a.stopping === b.stopping &&
            a.turnId === b.turnId &&
            a.startedAt?.getTime() === b.startedAt?.getTime(),
        },
      );
      const ownPermissions = computed(() => {
        let mine: Map<string, PendingPermission> | undefined;
        for (const pending of permissions().values()) {
          if (pending.agentId !== agentId) continue;
          mine ??= new Map();
          mine.set(pending.key, pending);
        }
        return mine ?? noPermissions;
      });

      return {
        agentId,
        tail,
        head,
        tasks,
        submissions,
        range,
        hasNewer,
        loadingOlder,
        timeline: computed((): TimelineView => {
          if (!synced()) return tail().length ? { status: "painted", items: tail() } : cold;
          return {
            status: "synced",
            items: tail(),
            range: range(),
            older: hasOlder() ? "available" : "none",
            newer: hasNewer() ? "available" : "none",
          };
        }),
        turn,
        sentMessages: computed(() => {
          const sent: string[] = [];
          // The live head is newer than the tail; both read from their newest row back.
          for (const lane of [head(), tail()]) {
            for (let index = lane.length - 1; index >= 0; index--) {
              const row = lane[index];
              if (row?.kind !== "user_message" || row.sender || !row.text.trim()) continue;
              if (row.text !== sent.at(-1)) sent.push(row.text);
            }
          }
          return sent;
        }),
        permissions: ownPermissions,
        queued: computed(() => queues().get(agentId) ?? noQueue),
        applyStream,
        applyPage(page) {
          batch(() => {
            applyStream({
              tail: page.items,
              head: page.head,
              acknowledgedClientMessageIds: page.acknowledgedClientMessageIds,
              taskSnapshot: latestTasks([...page.items, ...page.head]) ?? [],
            });
            range.set(page.range);
            if (page.older !== "unchanged") hasOlder.set(page.older === "available");
            hasNewer.set(page.newer);
            if (page.synchronized) synced.set(true);
          });
        },
        setRange: (next) => range.set(next),
        submit(message) {
          const clientMessageId = message.clientMessageId;
          if (!clientMessageId) throw new Error("A prompt the Composer sends needs its client id");
          const shown = appendSubmittedUserMessage({ ...lanes(), message });
          const started = promptSent(submissions.peek(), { clientMessageId });
          // The row and the busy turn appear together.
          batch(() => {
            applyStream(shown);
            setSubmissions(started);
          });
        },
        accept(clientMessageId) {
          setSubmissions(promptAccepted(submissions.peek(), clientMessageId));
        },
        reject(clientMessageId) {
          const { submissions: rest, outcome } = promptRefused(submissions.peek(), clientMessageId);
          if (outcome === "unknown") return outcome;
          batch(() => {
            if (outcome === "rejected")
              applyStream(removeSubmittedUserMessage({ ...lanes(), clientMessageId }));
            setSubmissions(rest);
          });
          return outcome;
        },
        handoff(message) {
          const joined = handoffCreatedAgentUserMessageToStream({ ...lanes(), message });
          const changed = joined.changedTail || joined.changedHead;
          if (changed) applyStream(joined);
          return changed;
        },
        clear() {
          batch(() => {
            tail.set(noRows);
            head.set(noRows);
            tasks.set(noTasks);
            submissions.set(noSubmissions);
            range.set(null);
            hasOlder.set(false);
            hasNewer.set(false);
            loadingOlder.set(false);
            synced.set(false);
          });
        },
      };
    }

    function conversation(agentId: string): Conversation {
      let found = conversations.get(agentId);
      if (!found) {
        found = open(agentId);
        conversations.set(agentId, found);
        const pending = handedOff.get(agentId);
        if (pending && pending.from !== model) {
          handedOff.delete(agentId);
          found.handoff(pending.message);
        }
      }
      return found;
    }

    const model: PaneModel = {
      serverId,
      client,
      features,
      hostLabel,
      link,
      backgroundTasks,
      services,
      agents,
      permissions,
      queues,
      queue: {
        read: (agentId) => queues.peek().get(agentId) ?? noQueue,
        write: (change) => queues.set(change(queues.peek() as Map<string, QueuedPrompt[]>)),
      },
      submissions: {
        begin: (agentId, message) => conversation(agentId).submit(message),
        accept: (agentId, clientMessageId) => conversation(agentId).accept(clientMessageId),
        reject: (agentId, clientMessageId) => conversation(agentId).reject(clientMessageId),
      },
      agent: (agentId) => agents().get(agentId),
      conversation,
      setClient: (next) => client.set(next),
      setLink(change) {
        const current = link.peek();
        const next = { ...current, ...change };
        next.everReady ||= next.ready;
        if ((Object.keys(next) as (keyof PaneLink)[]).some((key) => next[key] !== current[key]))
          link.set(next);
      },
      setBackgroundTasks: (next) => backgroundTasks.set(next),
      setServices: (next) => services.set(next),
      setFeatures: (next) => features.set(next),
      setAgents: (next) => agents.set(next),
      putAgent(agentId, change) {
        const current = agents.peek();
        const next = change(current.get(agentId));
        if (next === current.get(agentId)) return;
        const changed = new Map(current);
        if (next) changed.set(agentId, next);
        else changed.delete(agentId);
        agents.set(changed);
      },
      setPermissions: (next) => permissions.set(next.size ? next : noPermissions),
      handOffFirstPrompt(agentId, message) {
        // The Pane that shows the agent may have mounted already; otherwise it takes the prompt
        // when it opens the agent's conversation.
        let taken = false;
        for (const [other, receive] of receivers)
          if (other !== model && receive(agentId, message)) taken = true;
        if (!taken) handedOff.set(agentId, { message, from: model });
      },
      heldRows: () =>
        [...conversations.values()].flatMap((held) => [held.tail.peek(), held.head.peek()]),
      dispose() {
        batch(() => {
          for (const held of conversations.values()) held.clear();
          client.set(null);
          services.set(null);
          link.set(unlinked);
          backgroundTasks.set([]);
          features.set(null);
          hostLabel.set(undefined);
          agents.set(new Map());
          permissions.set(noPermissions);
          queues.set(new Map());
        });
        disposeRoot();
      },
    };
    live.add(model);
    receivers.set(model, (agentId, message) => {
      const shown = conversations.get(agentId);
      if (shown) shown.handoff(message);
      return shown !== undefined;
    });
    onCleanup(() => {
      live.delete(model);
      receivers.delete(model);
    });
    return model;
  });
}
