/**
 * The live stream of one Pane's conversation. Its events wait for the next paint and then reach
 * the conversation together, as one change, so a burst of streamed text draws once per frame. A
 * hidden Pane's events wait only a short while, since it has no paints.
 *
 * Once the conversation holds a page of the agent's record, a recorded row must follow the last
 * one it holds: one it already has is passed over, and one that leaves a gap makes the Pane read
 * the missing rows from the record instead.
 */
import type { TurnChange } from "@stoa/agent-core/live-turn";
import type { AgentConversation, TimelineRange } from "@stoa/agent-core/pane-model";
import {
  applyStreamEvent,
  reduceStreamUpdate,
  type StreamItem,
  type TodoEntry,
} from "@stoa/agent-core/transcript";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import { batch } from "@stoa/view/reactive";

/** The last row the conversation holds of a record epoch, from which missing rows are read. */
type ReadFrom = { epoch: string; endSeq: number };

export interface PaneEvent {
  event: AgentStreamEvent;
  epoch?: string;
  seq?: number;
  timestamp: Date;
}

/** Event types that end a turn, however it ended. */
const TURN_ENDS = new Set<AgentStreamEvent["type"]>([
  "turn_completed",
  "turn_failed",
  "turn_canceled",
]);

/** How an event moves the agent's turn: a turn starts, or one ends. */
export function turnActivity({ event, timestamp }: PaneEvent): TurnChange | undefined {
  if (event.type === "turn_started")
    return { kind: "started", turn: { turnId: event.turnId ?? null, startedAt: timestamp } };
  if (TURN_ENDS.has(event.type))
    return { kind: "ended", turnId: ("turnId" in event ? event.turnId : null) ?? null };
}

/** How long a hidden Pane's events wait without a paint. */
const UNPAINTED_WAIT_MS = 48;

/** Where a recorded row falls against the rows held: next, already held, after a gap, or the
 * first of a new record epoch. */
function placeRow(held: TimelineRange | null, epoch: string, seq: number) {
  if (!held) return "next";
  if (held.epoch !== epoch) return seq === 1 ? "new-epoch" : "passed";
  if (seq <= held.endSeq) return "passed";
  return seq === held.endSeq + 1 ? "next" : "gap";
}

function sameSpan(left: TimelineRange, right: TimelineRange) {
  return (
    left.epoch === right.epoch && left.startSeq === right.startSeq && left.endSeq === right.endSeq
  );
}

export class PaneEvents {
  private waiting: PaneEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private frame?: number;
  /** Reads of missing rows in flight, by where they read from. */
  private readonly reading = new Map<string, Promise<void>>();

  constructor(
    private readonly conversation: AgentConversation,
    /** Lets the Pane add what it knows about rows, such as a message's recorded images. */
    private readonly finish: (rows: StreamItem[]) => StreamItem[],
    private readonly readMissing: (from: ReadFrom) => Promise<void>,
  ) {}

  enqueue(event: PaneEvent) {
    this.waiting.push(event);
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => this.flush(), UNPAINTED_WAIT_MS);
    if (typeof requestAnimationFrame === "function")
      this.frame = requestAnimationFrame(() => this.flush());
  }

  /** Applies every waiting event now. */
  flush() {
    this.unschedule();
    const events = this.waiting;
    if (!events.length) return;
    this.waiting = [];
    const view = this.conversation.timeline.peek();
    const recorded = view.status === "synced";
    // The record has rows past the page the conversation holds, so a live row would land out of
    // order. The read of those rows brings these events' rows too.
    if (recorded && view.newer === "available") return;

    const before = {
      tail: view.status === "cold" ? [] : view.items,
      head: this.conversation.head.peek(),
      range: recorded ? view.range : null,
    };
    let { tail, head, range } = before;
    let tasks: TodoEntry[] | undefined;
    const acknowledged = new Set<string>();
    const gaps = new Map<string, ReadFrom>();

    for (const { event, epoch, seq, timestamp } of events) {
      const at =
        event.type === "timeline" && epoch !== undefined && seq !== undefined
          ? { epoch, seq }
          : undefined;
      if (recorded && at) {
        const place = placeRow(range, at.epoch, at.seq);
        if (place === "passed") continue;
        if (place === "gap" && range) {
          gaps.set(`${range.epoch}\u0000${range.endSeq}`, range);
          continue;
        }
        if (place === "new-epoch") {
          tail = [];
          head = [];
          range = null;
        }
        range = range
          ? { ...range, endSeq: at.seq }
          : { epoch: at.epoch, startSeq: at.seq, endSeq: at.seq };
      }
      // Before the record's page arrives, live rows build up in the head, apart from a prompt,
      // which settles against the one the Pane sent.
      const prompt = event.type === "timeline" && event.item.type === "user_message";
      if (!recorded && !prompt) {
        head = reduceStreamUpdate(head, event, timestamp, { source: "live", timelineCursor: at });
      } else {
        const next = applyStreamEvent({
          tail,
          head,
          event,
          timestamp,
          source: "live",
          timelineCursor: at,
          ...(recorded ? {} : { unmatchedUserMessageInsert: "head" as const }),
        });
        tail = next.tail;
        head = next.head;
        for (const id of next.acknowledgedClientMessageIds ?? []) acknowledged.add(id);
      }
      if (event.type === "timeline" && event.item.type === "todo") tasks = event.item.items;
    }

    batch(() => {
      if (tail !== before.tail || head !== before.head || acknowledged.size || tasks) {
        this.conversation.applyStream({
          ...(tail !== before.tail ? { tail: this.finish(tail) } : {}),
          ...(head !== before.head ? { head: this.finish(head) } : {}),
          ...(acknowledged.size ? { acknowledgedClientMessageIds: [...acknowledged] } : {}),
          ...(tasks ? { taskSnapshot: tasks } : {}),
        });
      }
      if (range && range !== before.range) this.moveRange(range, events.at(-1));
    });

    for (const [key, from] of gaps) this.read(key, from);
  }

  dispose() {
    this.unschedule();
    this.waiting = [];
    this.reading.clear();
  }

  /** Moves the conversation's span to `range`, unless the last event fell inside the span it has,
   * which a page read meanwhile may have widened. */
  private moveRange(range: TimelineRange, last: PaneEvent | undefined) {
    const held = this.conversation.range.peek();
    const inside =
      held &&
      last?.epoch === held.epoch &&
      last.seq !== undefined &&
      last.seq >= held.startSeq &&
      last.seq <= held.endSeq;
    if (held && (sameSpan(held, range) || inside)) return;
    this.conversation.setRange(range);
  }

  private read(key: string, from: ReadFrom) {
    if (this.reading.has(key)) return;
    const reading = this.readMissing(from);
    this.reading.set(key, reading);
    const done = () => {
      if (this.reading.get(key) === reading) this.reading.delete(key);
    };
    void reading.then(done, done);
  }

  private unschedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }
}
