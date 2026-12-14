/**
 * The subagents a provider runs under each agent (Claude's Task agents, Codex's spawned agents),
 * across every Pane, with the history of those a Pane opened. Keys join Host, parent agent and
 * child id, so one Host's Panes never meet another's.
 */
import { applyStreamEvent } from "@stoa/agent-core/transcript";
import type { AgentLifecycleStatus } from "@stoa/agent-protocol/agent-types";
import type {
  HostMessage,
  ProviderSubagentDescriptorPayload,
} from "@stoa/agent-protocol/pane-wire";
import { batch, effect, root, signal, untrack } from "@stoa/view/reactive";
import { PaneConnectionError, type StoaDaemonClient } from "../client";
import { text } from "../i18n/text";
import {
  type ChildHistory,
  emptyChildHistory,
  receiveChildEvent,
  receiveChildPage,
} from "../subagent-history";

type Child = ProviderSubagentDescriptorPayload;
type Update = Extract<HostMessage, { type: "agent.provider_subagents.update" }>["payload"];
type Page = Extract<
  HostMessage,
  { type: "agent.provider_subagents.timeline.get.response" }
>["payload"];

export type ProviderSubagentTimelineState = ChildHistory;

const parentKey = (host: string, parent: string) => `${host}\0${parent}\0`;

/** The key of one child of `parent` on `host`. */
export const providerSubagentKey = (host: string, parent: string, child: string) =>
  `${parentKey(host, parent)}${child}`;

export function providerSubagentLifecycleStatus(status: Child["status"]): AgentLifecycleStatus {
  if (status === "running") return "running";
  return status === "failed" ? "error" : "idle";
}

/** Every known child, by key. A new Map whenever one changes. */
export const subagentDescriptors = signal<ReadonlyMap<string, Child>>(new Map());
/** Histories of the children a Pane opened, by key. */
const histories = signal<ReadonlyMap<string, ChildHistory>>(new Map());
/** Finished children the person cleared from their parent's track. */
export const subagentsHiddenFromTrack = signal<ReadonlySet<string>>(new Set());

export function subagentDescriptor(key: string): Child | undefined {
  return subagentDescriptors().get(key);
}

export function subagentHistory(key: string): ChildHistory | undefined {
  return histories().get(key);
}

/** A finished child's history ends with its turn closed the way the child ended. */
function closeTurn(history: ChildHistory, child: Child | undefined): ChildHistory {
  if (!child || child.status === "running") return history;
  const { provider } = child;
  const event =
    child.status === "completed"
      ? ({ type: "turn_completed", provider } as const)
      : child.status === "failed"
        ? ({ type: "turn_failed", provider, error: text("subagents.turnFailed") } as const)
        : ({ type: "turn_canceled", provider, reason: "canceled" } as const);
  const next = applyStreamEvent({
    tail: history.tail,
    head: history.head,
    event,
    timestamp: new Date(child.updatedAt),
  });
  if (next.tail === history.tail && next.head === history.head) return history;
  return { ...history, tail: next.tail, head: next.head };
}

/** Records `child` and closes its history's turn when its status changed. */
function record(
  key: string,
  child: Child,
  previous: Child | undefined,
  descriptors: Map<string, Child>,
  timelines: Map<string, ChildHistory>,
  hidden: Set<string>,
) {
  descriptors.set(key, child);
  // A child that runs again comes back to the track.
  if (child.status === "running") hidden.delete(key);
  const history = timelines.get(key);
  if (history && previous?.status !== child.status) timelines.set(key, closeTurn(history, child));
}

function commit(
  descriptors: ReadonlyMap<string, Child>,
  timelines: ReadonlyMap<string, ChildHistory>,
  hidden: ReadonlySet<string>,
) {
  batch(() => {
    subagentDescriptors.set(descriptors);
    histories.set(timelines);
    if (hidden.size !== subagentsHiddenFromTrack.peek().size) subagentsHiddenFromTrack.set(hidden);
  });
}

/** Takes the Host's full list of `parent`'s children; children not listed are forgotten. */
export function replaceSubagentList(host: string, parent: string, children: readonly Child[]) {
  const prefix = parentKey(host, parent);
  const before = subagentDescriptors.peek();
  const descriptors = new Map([...before].filter(([key]) => !key.startsWith(prefix)));
  const listed = new Set(children.map((child) => prefix + child.id));
  const timelines = new Map(
    [...histories.peek()].filter(([key]) => !key.startsWith(prefix) || listed.has(key)),
  );
  const hidden = new Set(subagentsHiddenFromTrack.peek());
  for (const child of children) {
    const key = prefix + child.id;
    record(key, child, before.get(key), descriptors, timelines, hidden);
  }
  commit(descriptors, timelines, hidden);
}

/** Applies one change the Host sent about a child of some agent on `host`. */
export function applySubagentUpdate(host: string, update: Update) {
  if (update.kind === "upsert") {
    const child = update.subagent;
    const key = providerSubagentKey(host, child.parentAgentId, child.id);
    const descriptors = new Map(subagentDescriptors.peek());
    const timelines = new Map(histories.peek());
    const hidden = new Set(subagentsHiddenFromTrack.peek());
    record(key, child, descriptors.get(key), descriptors, timelines, hidden);
    commit(descriptors, timelines, hidden);
    return;
  }
  const key = providerSubagentKey(host, update.parentAgentId, update.subagentId);
  if (update.kind === "timeline") {
    receiveHistory(key, (history) => receiveChildEvent(history, update));
    return;
  }
  const descriptors = subagentDescriptors.peek();
  const timelines = histories.peek();
  if (!descriptors.has(key) && !timelines.has(key)) return;
  const remaining = new Map(descriptors);
  const kept = new Map(timelines);
  remaining.delete(key);
  kept.delete(key);
  batch(() => {
    subagentDescriptors.set(remaining);
    histories.set(kept);
  });
}

/** Takes a page of a child's history the Pane asked for. */
export function receiveSubagentPage(host: string, page: Page) {
  const key = providerSubagentKey(host, page.parentAgentId, page.subagentId);
  receiveHistory(key, (history) => receiveChildPage(history, page));
}

function receiveHistory(key: string, receive: (history: ChildHistory) => ChildHistory) {
  const all = histories.peek();
  const current = all.get(key) ?? emptyChildHistory;
  const next = receive(current);
  if (next === current) return;
  const closed = closeTurn(next, subagentDescriptors.peek().get(key));
  histories.set(new Map(all).set(key, closed));
}

/** Clears finished `children` of `parent` from its track; running ones stay. */
export function hideSubagentsFromTrack(host: string, parent: string, children: readonly string[]) {
  const descriptors = subagentDescriptors.peek();
  const hidden = new Set(subagentsHiddenFromTrack.peek());
  for (const child of children) {
    const key = providerSubagentKey(host, parent, child);
    if (descriptors.get(key)?.status !== "running") hidden.add(key);
  }
  if (hidden.size !== subagentsHiddenFromTrack.peek().size) subagentsHiddenFromTrack.set(hidden);
}

type ListClient = Pick<StoaDaemonClient, "listProviderSubagents">;
const listing = new WeakMap<ListClient, Map<string, Promise<void>>>();

/** Asks the Host for `parent`'s children; a request already under way is shared. */
export function refreshProviderSubagents(
  client: ListClient,
  host: string,
  parent: string,
): Promise<void> {
  const requests = listing.get(client) ?? new Map<string, Promise<void>>();
  listing.set(client, requests);
  const key = parentKey(host, parent);
  const running = requests.get(key);
  if (running) return running;
  const request = client
    .listProviderSubagents(parent)
    .then(({ subagents }) => replaceSubagentList(host, parent, subagents))
    .finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}

interface HistoryRequest {
  client: Pick<StoaDaemonClient, "fetchProviderSubagentTimeline">;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  limit: number;
}

/** Loads the page before the oldest loaded one; false when there is none or the history moved on. */
export async function loadOlderProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
}: HistoryRequest): Promise<boolean> {
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  const loaded = histories.peek().get(key);
  if (!loaded?.hasOlder || !loaded.cursor) return false;
  const { epoch, startSeq } = loaded.cursor;
  const page = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
    direction: "before",
    cursor: { epoch, seq: startSeq },
    limit,
    timeout: 10_000,
  });
  if (page.error || histories.peek().get(key)?.epoch !== epoch) return false;
  receiveSubagentPage(serverId, page);
  return true;
}

/**
 * Keeps a child's latest history loaded while a Pane shows it: loads the tail now and again
 * whenever the history says it fell behind. Returns the function that stops.
 */
export function observeProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
  reportError,
}: HistoryRequest & { reportError(error: unknown): void }): () => void {
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  const current = () => histories.peek().get(key);
  let stopped = false;
  let loading = false;
  async function loadTail() {
    if (stopped || loading) return;
    loading = true;
    let behind = false;
    try {
      const page = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
        direction: "tail",
        limit,
      });
      if (stopped) return;
      const before = current();
      receiveSubagentPage(serverId, page);
      const after = current();
      // The tail moved while it loaded: load again instead of waiting for the next change.
      behind = Boolean(
        after?.needsRefresh &&
          (after.epoch !== before?.epoch || after.cursor?.endSeq !== before?.cursor?.endSeq),
      );
    } catch (error) {
      if (!stopped && !(error instanceof PaneConnectionError)) reportError(error);
    } finally {
      loading = false;
    }
    if (behind) void loadTail();
  }
  const stopWatching = root((dispose) => {
    let seen = histories.peek().get(key);
    effect(() => {
      const history = histories().get(key);
      if (history === seen) return;
      seen = history;
      if (history?.needsRefresh) untrack(() => void loadTail());
    });
    return dispose;
  });
  void loadTail();
  return () => {
    stopped = true;
    stopWatching();
  };
}

/** Forgets every child, for tests. */
export function resetSubagents(): void {
  batch(() => {
    subagentDescriptors.set(new Map());
    histories.set(new Map());
    subagentsHiddenFromTrack.set(new Set());
  });
}
