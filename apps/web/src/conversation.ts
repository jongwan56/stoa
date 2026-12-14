/** The person's Stoa conversation on each Host: Stoa's own companion that talks across the
 * Host's Agent Panes. The Host keeps the conversation; this holds what the device last read of
 * it and applies the changes the Server pushes to this person's devices. */
import { agentText } from "@stoa/agent-core/agent-text";
import { readModelCatalog } from "@stoa/agent-core/model-catalog";
import type { ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import { ProviderSnapshotEntrySchema } from "@stoa/agent-protocol/pane-snapshot";
import { type Accessor, computed, effect, type Signal, signal, untrack } from "@stoa/view";
import { api } from "./api";
import type {
  ConversationAction,
  ConversationAgent,
  ConversationEntry,
  ConversationEvent,
  ConversationState,
  ConversationSummary,
} from "./generated/v3-http-api.schema";
import { launchableAgents } from "./host-agents";
import { text } from "./i18n/text";
import { messageOf } from "./workspace-shell/error-message";

export interface ConversationView {
  /** The current conversation, once read from a Host that keeps a history. */
  conversationId: string | null;
  entries: readonly ConversationEntry[];
  /** Whether the companion is answering. */
  running: boolean;
  /** The person's live voice session in this conversation, on whichever device holds it. */
  voice: { sessionId: string } | null;
  /** The agent the conversation runs on once it has begun, or the one it inherits before; `null`
   * when it has none yet. */
  agent: ConversationAgent | null;
  /** Whether the conversation was read from the Host at least once. */
  loaded: boolean;
  /** An action from this device is on its way. */
  pending: boolean;
  error: string | null;
}

export const EMPTY_CONVERSATION: ConversationView = {
  conversationId: null,
  entries: [],
  running: false,
  voice: null,
  agent: null,
  loaded: false,
  pending: false,
  error: null,
};

/** The view after reading the conversation from the Host. */
export function conversationFromState(state: ConversationState): ConversationView {
  return {
    ...EMPTY_CONVERSATION,
    conversationId: state.conversationId ?? null,
    entries: state.entries,
    running: state.running,
    voice: state.voice ? { sessionId: state.voice.sessionId } : null,
    agent: state.agent ?? null,
    loaded: true,
  };
}

/** Applies one pushed change. `showPane` asks the screen for something and changes nothing here. */
export function applyConversationEvent(
  view: ConversationView,
  event: ConversationEvent,
): ConversationView {
  switch (event.type) {
    case "entry": {
      const index = view.entries.findIndex((entry) => entry.id === event.entry.id);
      const entries =
        index < 0
          ? [...view.entries, event.entry]
          : view.entries.map((entry, at) => (at === index ? event.entry : entry));
      // A conversation's first entry carries the agent it fixed the conversation on.
      return { ...view, entries, agent: event.agent ?? view.agent };
    }
    case "delta": {
      const index = view.entries.findIndex((entry) => entry.id === event.id);
      const entries =
        index < 0
          ? [
              ...view.entries,
              { id: event.id, role: "assistant" as const, text: event.text, atMs: Date.now() },
            ]
          : view.entries.map((entry, at) =>
              at === index ? { ...entry, text: entry.text + event.text } : entry,
            );
      return { ...view, entries };
    }
    case "running":
      return { ...view, running: event.running, error: event.running ? null : view.error };
    case "error":
      // Every device of the person gets it; a Host sentence reads in this page's language.
      return { ...view, error: agentText(event.messageText, event.message) };
    case "cleared":
      // The new conversation's ID comes with the next read; it has no history entry until then. It
      // runs on the agent of the one before. Starting anew ends the voice.
      return {
        ...view,
        conversationId: null,
        entries: [],
        running: false,
        voice: null,
        error: null,
      };
    case "voice":
      return { ...view, voice: event.voice ? { sessionId: event.voice.sessionId } : null };
    default:
      return view;
  }
}

const views = new Map<string, Signal<ConversationView>>();
/** How many times each Host's current conversation was switched (`cleared`, `opened`, or this
 * device's own start or open), so a read begun before a switch does not bring the earlier one back. */
const switches = new Map<string, number>();

/** A switch this device asked for, whose own `cleared` or `opened` is not another switch. */
const ownSwitches = new Map<
  string,
  { type: "cleared" } | { type: "opened"; conversationId: string }
>();

function switched(daemonId: string) {
  switches.set(daemonId, (switches.get(daemonId) ?? 0) + 1);
  // What was pushed for the conversation left behind does not compare with any later reply.
  pushesOf(daemonId).entries.clear();
  pushesOf(daemonId).writing.clear();
}

/** When each part of each Host's conversation was last pushed, in the order pushes came, so a read
 * of the same conversation knows which of its parts came after it: each entry by ID, and whether it
 * is answering, its voice and its error. */
interface Pushes {
  count: number;
  entries: Map<string, number>;
  running: number;
  voice: number;
  error: number;
  /** The first entry's push, which carries the agent it fixed. */
  agent: number;
  /** Answers still being written: pushed in parts, not yet whole, so not yet kept by the Host. */
  writing: Set<string>;
}
/** Entry pushes remembered per Host; a conversation keeps 500 entries. */
const REMEMBERED_ENTRY_PUSHES = 1000;
const pushes = new Map<string, Pushes>();

function pushesOf(daemonId: string): Pushes {
  let seen = pushes.get(daemonId);
  if (!seen) {
    seen = {
      count: 0,
      entries: new Map(),
      running: 0,
      voice: 0,
      error: 0,
      agent: 0,
      writing: new Set(),
    };
    pushes.set(daemonId, seen);
  }
  return seen;
}

function pushed(daemonId: string, event: ConversationEvent) {
  const seen = pushesOf(daemonId);
  seen.count += 1;
  if (event.type === "entry") {
    seen.entries.set(event.entry.id, seen.count);
    seen.writing.delete(event.entry.id);
  }
  if (event.type === "entry" && event.agent) seen.agent = seen.count;
  if (event.type === "delta") {
    seen.entries.set(event.id, seen.count);
    seen.writing.add(event.id);
  }
  for (const id of seen.entries.keys()) {
    if (seen.entries.size <= REMEMBERED_ENTRY_PUSHES) break;
    seen.entries.delete(id);
  }
  if (event.type === "running") seen.running = seen.count;
  if (event.type === "error") seen.error = seen.count;
  if (event.type === "voice") seen.voice = seen.count;
}

/** How many times the conversation on `daemonId` was switched, to compare before and after a
 * request. */
export function conversationSwitches(daemonId: string): number {
  return switches.get(daemonId) ?? 0;
}
const showPaneListeners = new Set<(daemonId: string, paneId: string) => void>();
const voiceListeners = new Set<(daemonId: string, sessionId: string | null) => void>();

function announceVoice(daemonId: string) {
  const sessionId = conversationView(daemonId).peek().voice?.sessionId ?? null;
  for (const listener of voiceListeners) listener(daemonId, sessionId);
}

/** The conversation on `daemonId` as this device knows it. */
export function conversationView(daemonId: string): Signal<ConversationView> {
  let view = views.get(daemonId);
  if (!view) {
    view = signal(EMPTY_CONVERSATION);
    views.set(daemonId, view);
  }
  return view;
}

/** Called for each `conversationEvent` the Server pushes. */
export function receiveConversationEvent(daemonId: string, event: ConversationEvent) {
  if (event.type === "showPane") {
    for (const listener of showPaneListeners) listener(daemonId, event.paneId);
    return;
  }
  if (event.type === "cleared" || event.type === "opened") {
    const own = ownSwitches.get(daemonId);
    const mine =
      own?.type === event.type &&
      (event.type !== "opened" ||
        (own.type === "opened" && own.conversationId === event.conversationId));
    if (mine) ownSwitches.delete(daemonId);
    else switched(daemonId);
    if (event.type === "opened") {
      // Another device opened an earlier conversation; this one reads it. Its own open's reply
      // brings the conversation instead.
      if (!mine) void loadConversation(daemonId);
      return;
    }
  }
  pushed(daemonId, event);
  conversationView(daemonId).update((view) => applyConversationEvent(view, event));
  if (event.type === "voice" || event.type === "cleared") announceVoice(daemonId);
}

/** Listens for which voice session the Host holds now (`null` for none), as pushed or read;
 * returns the unsubscribe. */
export function onConversationVoice(
  listener: (daemonId: string, sessionId: string | null) => void,
): () => void {
  voiceListeners.add(listener);
  return () => voiceListeners.delete(listener);
}

/** Replaces this device's copy outright, as a fixture shows a state. Replies to requests go through
 * `reconcile`. */
export function applyConversationState(daemonId: string, state: ConversationState) {
  conversationView(daemonId).set(conversationFromState(state));
  announceVoice(daemonId);
}

/** When a request to a Host left: how often its conversation had been switched and how many
 * changes had been pushed. */
export interface Asked {
  switches: number;
  pushes: number;
  /** It left while this device's own open or clear was on its way, so it may tell of either
   * conversation; that request's own reply tells which. */
  amidSwitch: boolean;
}

/** Notes when a request leaves, for `reconcile` to read its reply against. */
export function asked(daemonId: string): Asked {
  return {
    switches: switches.get(daemonId) ?? 0,
    pushes: pushesOf(daemonId).count,
    amidSwitch: ownSwitches.has(daemonId),
  };
}

/**
 * Takes in the conversation a Host returned for a request that left at `when`. A reply describes
 * the conversation as it was when the Host answered, so what was pushed after the request left is
 * newer and stays, part by part: each entry pushed since keeps its pushed form, and whether it is
 * answering, its voice, its error and a first entry's agent stay as pushed when they were pushed
 * since; the rest is the reply's. A reply for a conversation that was switched since is not this
 * one's: it changes nothing and returns false.
 */
export function reconcile(daemonId: string, state: ConversationState, when: Asked): boolean {
  if ((switches.get(daemonId) ?? 0) !== when.switches || when.amidSwitch) return false;
  const seen = pushesOf(daemonId);
  const newer = (count: number) => count > when.pushes;
  const read = conversationFromState(state);
  conversationView(daemonId).update((current) => {
    const later = current.entries.filter((entry) => newer(seen.entries.get(entry.id) ?? 0));
    const inRead = (entry: ConversationEntry) => read.entries.some((kept) => kept.id === entry.id);
    // An answer still being written is not kept by the Host yet, whenever its parts came.
    const added = current.entries.filter(
      (entry) => !inRead(entry) && (later.includes(entry) || seen.writing.has(entry.id)),
    );
    const entries = [
      ...read.entries.map((entry) => later.find((pushed) => pushed.id === entry.id) ?? entry),
      ...added,
    ];
    return {
      ...read,
      entries,
      running: newer(seen.running) ? current.running : read.running,
      voice: newer(seen.voice) ? current.voice : read.voice,
      error: newer(seen.error) ? current.error : read.error,
      agent: newer(seen.agent) ? current.agent : (read.agent ?? current.agent),
      pending: current.pending,
    };
  });
  announceVoice(daemonId);
  return true;
}

/** Listens for the companion asking the screen to show a Pane; returns the unsubscribe. */
export function onConversationShowPane(
  listener: (daemonId: string, paneId: string) => void,
): () => void {
  showPaneListeners.add(listener);
  return () => showPaneListeners.delete(listener);
}

/** Reads the conversation on `daemonId` again from its Host. */
export async function loadConversation(daemonId: string) {
  const when = asked(daemonId);
  try {
    // A read across a switch is not this conversation's; the switch brings its own.
    reconcile(daemonId, await api.conversation(daemonId, { type: "read" }), when);
  } catch (reason) {
    conversationView(daemonId).update((current) => ({ ...current, error: messageOf(reason) }));
  }
}

/** Changes pushed while the device was disconnected are not replayed, so read the conversations
 * this device showed, or failed to read, again. */
export function reloadConversations() {
  for (const [daemonId, view] of views) {
    const { loaded, error } = view.peek();
    // One shown before, or one whose first read failed.
    if (loaded || error) void loadConversation(daemonId);
  }
  for (const [daemonId, list] of agentLists)
    if (list.peek().status === "failed") void loadConversationAgents(daemonId);
}

/** The person's conversations on `daemonId`, the latest active first. */
export async function conversationHistory(daemonId: string): Promise<ConversationSummary[]> {
  const when = asked(daemonId);
  const state = await api.conversation(daemonId, { type: "history" });
  reconcile(daemonId, state, when);
  return state.history ?? [];
}

/** The agents a conversation can run on a Host: `idle` until asked, `loading` until it answers,
 * `failed` with why when it could not be read. */
export type ConversationAgents =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; entries: ProviderSnapshotEntry[] }
  | { status: "failed"; error: string };

const agentLists = new Map<string, Signal<ConversationAgents>>();

/** The agents a conversation can run on `daemonId`, with their models, as last read. */
export function conversationAgents(daemonId: string): Signal<ConversationAgents> {
  let list = agentLists.get(daemonId);
  if (!list) {
    list = signal<ConversationAgents>({ status: "idle" });
    agentLists.set(daemonId, list);
  }
  return list;
}

/** Codex and Claude Code, the agents Stoa's own features run on. */
const OWN_FEATURE_AGENTS = ["codex", "claude"];

/**
 * The agents a conversation can run on `daemonId` now, read while `active`: the models last read
 * from the Host, kept to the agents the Host reports turned on and installed. They are read on
 * becoming active after no read or one that was empty or failed, and again when the Host reports
 * an agent the last finished read lacks, including one reported while a read was on its way.
 */
export function hostConversationAgents(
  daemonId: Accessor<string | null>,
  active: Accessor<boolean>,
  load: (daemonId: string) => Promise<void> = loadConversationAgents,
): Accessor<ConversationAgents> {
  const launchable = launchableAgents(() => daemonId() ?? undefined);
  const offered = computed(() =>
    launchable()
      ?.map((agent) => agent.id)
      .filter((id) => OWN_FEATURE_AGENTS.includes(id)),
  );
  /** The Host's agents each read was asked with, by Host, so one Host's report reads once. */
  const askedFor = new Map<string, string>();
  const ask = (id: string) => {
    askedFor.set(id, JSON.stringify(untrack(offered) ?? null));
    void load(id);
  };
  effect(() => {
    const id = daemonId();
    if (!id || !active()) return;
    untrack(() => {
      const read = conversationAgents(id).peek();
      if (
        read.status === "idle" ||
        read.status === "failed" ||
        (read.status === "ready" && read.entries.length === 0)
      )
        ask(id);
    });
  });
  effect(() => {
    const id = daemonId();
    const wanted = offered();
    const read = id ? conversationAgents(id)() : null;
    if (!id || !active() || !wanted || read?.status !== "ready") return;
    const lacks = wanted.some((agent) => !read.entries.some((entry) => entry.provider === agent));
    if (lacks && askedFor.get(id) !== JSON.stringify(wanted)) untrack(() => ask(id));
  });
  return computed((): ConversationAgents => {
    const id = daemonId();
    if (!id) return { status: "idle" };
    const read = conversationAgents(id)();
    const wanted = offered();
    if (read.status !== "ready" || !wanted) return read;
    return {
      status: "ready",
      entries: read.entries.filter((entry) => wanted.includes(entry.provider)),
    };
  });
}

/** Reads the agents and models a conversation can run on `daemonId` from its Host. */
export async function loadConversationAgents(daemonId: string) {
  const list = conversationAgents(daemonId);
  list.set({ status: "loading" });
  try {
    const state = await api.conversation(daemonId, { type: "agents" });
    if (!state.agents) throw new Error(text("conversation.errors.noAgentList"));
    const entries = state.agents.map((agent) => {
      const entry = ProviderSnapshotEntrySchema.parse(agent);
      return entry.models ? { ...entry, models: readModelCatalog(entry.models) } : entry;
    });
    list.set({ status: "ready", entries });
  } catch (reason) {
    list.set({ status: "failed", error: messageOf(reason) });
  }
}

/** Makes an earlier conversation the current one. Resolves false on failure, shown in the view. */
export async function openConversation(daemonId: string, conversationId: string) {
  const view = conversationView(daemonId);
  view.update((current) => ({ ...current, pending: true, error: null }));
  switched(daemonId);
  const when = asked(daemonId);
  ownSwitches.set(daemonId, { type: "opened", conversationId });
  let failure: string | null = null;
  try {
    const state = await api.conversation(daemonId, { type: "open", conversationId });
    ownSwitches.delete(daemonId);
    // Switched again since by another device: read what is current now. Nothing is sent until
    // the conversation shown is the Host's.
    if (!reconcile(daemonId, state, when)) await loadConversation(daemonId);
  } catch (reason) {
    failure = messageOf(reason);
    // The Host may have opened it all the same; show what is current there.
    ownSwitches.delete(daemonId);
    await loadConversation(daemonId);
  }
  view.update((current) => ({ ...current, pending: false, error: failure ?? current.error }));
  return failure === null;
}

/** Sends, stops or starts a new conversation; the result arrives as pushed changes. Resolves
 * false on failure. */
export async function actOnConversation(
  daemonId: string,
  action: Exclude<
    ConversationAction,
    {
      type: "read" | "voiceStart" | "voiceStop" | "view" | "history" | "open" | "agents";
    }
  >,
): Promise<boolean> {
  const view = conversationView(daemonId);
  view.update((current) => ({ ...current, pending: true, error: null }));
  const clearing = action.type === "clear";
  if (clearing) switched(daemonId);
  const when = asked(daemonId);
  if (clearing) ownSwitches.set(daemonId, { type: "cleared" });
  try {
    const state = await api.conversation(daemonId, action);
    if (clearing) ownSwitches.delete(daemonId);
    // Switched since by another device: read what is current now.
    if (!reconcile(daemonId, state, when)) await loadConversation(daemonId);
    view.update((current) => ({ ...current, pending: false }));
    return true;
  } catch (reason) {
    if (clearing) {
      // The Host may have started anew all the same; show what is current there.
      ownSwitches.delete(daemonId);
      await loadConversation(daemonId);
    }
    view.update((current) => ({ ...current, pending: false, error: messageOf(reason) }));
    return false;
  }
}
