import {
  type ConversationFind,
  type ConversationFindHost,
  createConversationFind,
} from "@stoa/agent-core/conversation-search";
import { hydrateStreamState, type StreamItem } from "@stoa/agent-core/transcript";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import { afterEach, describe, expect, test, vi } from "vitest";

const epoch = "provider-epoch";
const query = "needle";
const time = new Date("2026-11-20T09:00:00Z");
type Answer = Awaited<ReturnType<ConversationFindHost["search"]>>;
type Source = Extract<AgentStreamEvent, { type: "timeline" }>["item"];
const reply = (...hits: (number | { seq: number; count: number })[]): Answer => ({
  agentId: "native-agent",
  requestId: "native-search",
  epoch,
  nextCursor: null,
  error: null,
  locations: hits.map((hit) =>
    typeof hit === "number"
      ? { seq: hit, role: "assistant", count: 1 }
      : { ...hit, role: "assistant" },
  ),
});
const visible = (seq: number): StreamItem => ({
  kind: "assistant_message",
  id: `text-${seq}`,
  timestamp: time,
  text: query,
  timelineCursor: { epoch, seq },
});
const opened: ConversationFind[] = [];
afterEach(() => {
  for (const find of opened.splice(0)) find.close();
});

function draft(overrides: Partial<ConversationFindHost> = {}) {
  const ports = {
    search: vi.fn<ConversationFindHost["search"]>(async () => reply()),
    load: vi.fn<ConversationFindHost["load"]>(async () => undefined),
    reveal: vi.fn<ConversationFindHost["reveal"]>(async (_id, _query, occurrence) => ({
      count: 1,
      occurrence: Math.max(0, occurrence),
    })),
    clear: vi.fn(),
  };
  const find = createConversationFind({ ...ports, ...overrides });
  const snapshot = () => find.state();
  return {
    find,
    ports,
    snapshot,
    async shows(fields: Partial<ReturnType<typeof snapshot>>) {
      await expect.poll(snapshot).toMatchObject(fields);
    },
    open(rows: StreamItem[] = [], cursor: string | null = epoch) {
      find.history(cursor, rows);
      opened.push(find);
      find.open();
      find.search(query);
    },
  };
}

describe("matching native history", () => {
  test("a merged answer spanning suppressed tasks is loaded only once and retains both matches", async () => {
    const packets: Source[] = [
      { type: "assistant_message", text: "One **needle** " },
      {
        type: "tool_call",
        callId: "task",
        name: "TaskCreate",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: {}, output: null },
      },
      { type: "assistant_message", text: "two needle" },
    ];
    const history = hydrateStreamState(
      packets.map((item, index) => ({
        event: { type: "timeline", provider: "claude", item },
        timestamp: time,
        timelineCursor: { epoch, seq: index + 1 },
      })),
      { source: "canonical" },
    );
    expect(history).toHaveLength(1);
    const reveal = vi.fn<ConversationFindHost["reveal"]>(async (_id, _query, occurrence) => ({
      count: 2,
      occurrence: occurrence < 0 ? 1 : occurrence,
    }));
    const load = vi.fn<ConversationFindHost["load"]>(async () => {
      view.find.history(epoch, history);
    });
    const view = draft({ load, reveal });
    view.ports.search.mockResolvedValue(reply(1, 3));
    view.open();
    await view.shows({ status: "settled", occurrence: 0 });
    view.find.next();
    await view.shows({ occurrence: 1 });
    view.find.next();
    await view.shows({ occurrence: 0 });
    view.find.previous();
    await view.shows({ occurrence: 1 });
    expect(reveal.mock.calls.map(([, , offset]) => offset)).toEqual([0, 1, 0, -1]);
    expect(load).toHaveBeenCalledExactlyOnceWith(epoch, 1);
  });

  test("a match only in Markdown source is skipped in favor of the visible result", async () => {
    const view = draft();
    view.ports.search.mockResolvedValue(reply(1, 2));
    view.ports.reveal.mockImplementation(async (id) => ({
      count: id === "text-1" ? 0 : 1,
      occurrence: 0,
    }));
    view.open([visible(1), visible(2)]);
    await view.shows({ selected: "text-2", status: "settled" });
    expect(view.ports.reveal.mock.calls.map(([id]) => id)).toEqual(["text-1", "text-2"]);
    expect(view.ports.load).not.toHaveBeenCalled();
  });

  test("a returned search hit may arrive before the conversation is initially loaded", async () => {
    const load = vi.fn<ConversationFindHost["load"]>(async () => {
      view.find.history(epoch, [visible(1)]);
    });
    const view = draft({ load });
    view.ports.search.mockResolvedValue(reply(1));
    view.open([], null);
    await view.shows({ status: "settled", selected: "text-1", count: 1, failure: null });
    expect(load).toHaveBeenCalledExactlyOnceWith(epoch, 1);
  });

  test.each([true, false])(
    "counts across messages using visible matches or Host estimates (estimated: %s)",
    async (estimated) => {
      const view = draft();
      view.ports.search.mockResolvedValue(
        estimated ? reply({ seq: 1, count: 2 }, { seq: 2, count: 3 }) : reply(1, 2),
      );
      view.ports.reveal.mockImplementation(async (id, _query, occurrence) => {
        const count = id === "text-1" ? 2 : 1;
        return { count, occurrence: occurrence < 0 ? count - 1 : occurrence };
      });
      view.open([visible(1), visible(2)]);
      const initialCount = estimated ? 5 : 3;
      await view.shows({ selected: "text-1", occurrence: 0, count: initialCount });
      view.find.next();
      await view.shows({ occurrence: 1, count: initialCount });
      view.find.next();
      await view.shows({ selected: "text-2", occurrence: 2, count: 3 });
      view.find.previous();
      await view.shows({ selected: "text-1", occurrence: 1, count: 3 });
    },
  );
});

describe("search request lifetimes", () => {
  test("a search response after close cannot load or reveal a row", async () => {
    let send: (result: Answer) => void = () => undefined;
    const pending = new Promise<Answer>((resolve) => {
      send = resolve;
    });
    const view = draft();
    view.ports.search.mockReturnValue(pending);
    view.open([visible(1)]);
    await expect.poll(() => view.ports.search.mock.calls.length).toBe(1);
    view.find.close();
    send(reply(1));
    await pending;
    expect(view.ports.load).not.toHaveBeenCalled();
    expect(view.ports.reveal).not.toHaveBeenCalled();
    expect(view.snapshot()).toMatchObject({ open: false, status: "idle" });
  });

  test("a disconnected search remains retryable and differs from zero matches", async () => {
    const view = draft();
    view.ports.search.mockRejectedValueOnce(new Error("Disconnected"));
    view.open();
    await view.shows({ status: "failed", failure: "connection" });
    view.find.retry();
    await view.shows({ status: "settled", count: 0, failure: null });
  });

  test("a failed timeline load reports the Host connection failure", async () => {
    const view = draft();
    view.ports.search.mockResolvedValue(reply(1));
    view.ports.load.mockRejectedValueOnce(new Error("Disconnected"));
    view.open();
    await view.shows({ status: "failed", failure: "connection" });
    expect(view.ports.reveal).not.toHaveBeenCalled();
  });

  test("replacing the entire timeline epoch invalidates the active result", async () => {
    const view = draft();
    view.ports.search.mockResolvedValue(reply(1));
    const row = visible(1);
    view.open([row]);
    await view.shows({ status: "settled" });
    view.find.history("restarted-session", [
      { ...row, timelineCursor: { epoch: "restarted-session", seq: 1 } },
    ]);
    expect(view.snapshot()).toMatchObject({ status: "failed", failure: "historyChanged" });
  });
});
