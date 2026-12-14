import { PaneConnectionError } from "@stoa/agent-core/client";
import {
  applySubagentUpdate,
  hideSubagentsFromTrack,
  loadOlderProviderSubagentTimeline,
  observeProviderSubagentTimeline,
  providerSubagentKey,
  receiveSubagentPage,
  replaceSubagentList,
  resetSubagents,
  subagentDescriptor,
  subagentHistory,
  subagentsHiddenFromTrack,
} from "@stoa/agent-core/subagents";
import { createOlderPaging } from "@stoa/agent-core/viewport-paging";
import type { ProviderSubagentDescriptorPayload } from "@stoa/agent-protocol/pane-wire";
import { afterEach, describe, expect, test, vi } from "vitest";

const address = { serverId: "host-a", parentAgentId: "root", subagentId: "reviewer" };
const { serverId, parentAgentId, subagentId } = address;
const childKey = providerSubagentKey(serverId, parentAgentId, subagentId);
const stamp = "2026-11-20T09:00:00.000Z";
const time = (seq: number) => new Date(Date.parse(stamp) + seq * 1_000).toISOString();
type Page = Parameters<typeof receiveSubagentPage>[1];
type Live = Extract<Parameters<typeof applySubagentUpdate>[1], { kind: "timeline" }>;
type Row = Page["rows"][number];
type Client = Parameters<typeof observeProviderSubagentTimeline>[0]["client"];

afterEach(() => {
  vi.useRealTimers();
  resetSubagents();
});

function descriptor(
  status: ProviderSubagentDescriptorPayload["status"] = "running",
  id = subagentId,
  updated = 0,
): ProviderSubagentDescriptorPayload {
  return {
    id,
    parentAgentId,
    status,
    provider: "codex",
    title: "Review",
    description: null,
    toolCallId: `call-${id}`,
    createdAt: stamp,
    updatedAt: time(updated),
  };
}
function publish(subagent: ProviderSubagentDescriptorPayload) {
  applySubagentUpdate(serverId, { kind: "upsert", subagent });
}
function list(...children: ProviderSubagentDescriptorPayload[]) {
  replaceSubagentList(serverId, parentAgentId, children);
}
function live(seq: number, item: Live["item"] | string, epoch = "active") {
  applySubagentUpdate(serverId, {
    kind: "timeline",
    parentAgentId,
    subagentId,
    provider: "codex",
    epoch,
    seq,
    timestamp: time(seq),
    item:
      typeof item === "string"
        ? { type: "assistant_message", text: item, messageId: "answer" }
        : item,
  });
}
function assistant(from: number, to: number, text: string): Row {
  return {
    seq: to,
    seqStart: from,
    seqEnd: to,
    sourceSeqRanges: [{ startSeq: from, endSeq: to }],
    timestamp: time(to),
    item: { type: "assistant_message", text, messageId: "answer" },
  };
}
function page(rows: Row[], flags: Partial<Page> = {}): Page {
  const first = Math.min(...rows.map((row) => row.seqStart ?? row.seq));
  const last = Math.max(...rows.map((row) => row.seqEnd ?? row.seq));
  const epoch = flags.epoch ?? "active";
  return {
    requestId: "history",
    parentAgentId,
    subagentId,
    provider: "codex",
    epoch,
    direction: "tail",
    projection: "projected",
    window: { minSeq: 1, maxSeq: last, nextSeq: last + 1 },
    startCursor: { epoch, seq: first },
    endCursor: { epoch, seq: last },
    hasOlder: false,
    hasNewer: false,
    reset: false,
    gap: false,
    staleCursor: false,
    rows,
    error: null,
    ...flags,
  };
}
function applyPage(rows: Row[], flags?: Partial<Page>) {
  receiveSubagentPage(serverId, page(rows, flags));
}

const current = () => subagentHistory(childKey);
function output() {
  const timeline = current();
  if (!timeline) return "";
  return [...timeline.tail, ...timeline.head]
    .flatMap((row) => (row.kind === "assistant_message" ? [row.text] : []))
    .join("");
}
function hide() {
  hideSubagentsFromTrack(serverId, parentAgentId, [subagentId]);
}
const hidden = () => subagentsHiddenFromTrack().has(childKey);
const known = () => Boolean(subagentDescriptor(childKey));

describe("native child records", () => {
  test("joins history and newer output before the provider declares completion", () => {
    publish(descriptor());
    live(2, "new output");
    applyPage([assistant(1, 1, "older history, ")], { hasNewer: true });
    const before = current();
    publish(descriptor("running", subagentId, 1));
    expect(current()).toBe(before);
    publish(descriptor("completed", subagentId, 2));
    expect(subagentDescriptor(childKey)?.status).toBe("completed");
    expect(current()?.head).toEqual([]);
    expect(output()).toBe("older history, new output");
  });

  test("a missing child is removed from the current list with its cached timeline", () => {
    live(1, "some output");
    expect(current()).toBeDefined();
    list();
    expect(current()).toBeUndefined();
  });

  test("hiding a completed child leaves its descriptor and transcript available", () => {
    publish(descriptor("completed"));
    live(1, "recorded output");
    const original = current();
    hide();
    expect(hidden()).toBe(true);
    expect(known()).toBe(true);
    expect(original).toBe(current());
    expect(output()).toBe("recorded output");
  });

  test("a hidden child reappears when it resumes work", () => {
    const finished = descriptor("completed");
    publish(finished);
    hide();
    list(finished);
    expect(hidden()).toBe(true);
    publish(descriptor("running", subagentId, 5));
    expect(hidden()).toBe(false);
  });

  test.each(["snapshot", "removal"])("local dismissal survives a temporary %s", (mode) => {
    const finished = descriptor("completed");
    publish(finished);
    hide();
    if (mode === "snapshot") list();
    else applySubagentUpdate(serverId, { kind: "remove", parentAgentId, subagentId });
    expect(known()).toBe(false);
    expect(hidden()).toBe(true);
    publish(finished);
    expect(hidden()).toBe(true);
  });

  test.each(["descriptor first", "output first"])(
    "completed children retain only settled rows with %s",
    (order) => {
      if (order === "descriptor first") publish(descriptor("completed"));
      live(1, "recorded result");
      if (order === "output first") {
        expect(current()?.head.length).toBeGreaterThan(0);
        list(descriptor("completed"));
      }
      expect(current()?.head).toEqual([]);
      expect(current()?.tail).toMatchObject([
        { kind: "assistant_message", text: "recorded result" },
      ]);
    },
  );
});

describe("child transcripts", () => {
  test("prepends the requested older page and closes pagination at sequence one", () => {
    applyPage([assistant(2, 2, "recent")], { hasOlder: true });
    applyPage([assistant(1, 1, "first, ")], {
      direction: "before",
      hasNewer: true,
      window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
    });
    expect(current()).toMatchObject({ cursor: { startSeq: 1, endSeq: 2 }, hasOlder: false });
    expect(output()).toBe("first, recent");
  });

  test("backfilling older rows preserves a live streaming answer in the head", () => {
    applyPage([assistant(2, 2, "mid ")], { hasOlder: true });
    live(3, {
      type: "tool_call",
      name: "shell",
      callId: "step",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "check" },
    });
    live(4, "live tail");
    expect(current()?.head).toMatchObject([{ kind: "assistant_message", text: "live tail" }]);

    applyPage([assistant(1, 1, "first, ")], {
      direction: "before",
      hasNewer: true,
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    });
    expect(current()).toMatchObject({ cursor: { startSeq: 1, endSeq: 4 }, hasOlder: false });
    expect(current()?.head).toMatchObject([{ kind: "assistant_message", text: "live tail" }]);
    expect(output()).toBe("first, mid live tail");
  });

  test("an after page preserves an earlier live head row it did not fold", () => {
    applyPage([assistant(1, 1, "first ")]);
    live(2, {
      type: "tool_call",
      name: "shell",
      callId: "step",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "check" },
    });
    live(3, "before gap ");
    applyPage([assistant(4, 4, "after gap")], {
      direction: "after",
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    });
    expect(current()?.head).toEqual([]);
    expect(output()).toBe("first before gap after gap");
  });

  test("a delayed packet from the previous epoch cannot enter the current timeline", () => {
    applyPage([assistant(2, 2, "new epoch")], { epoch: "replacement", reset: true });
    live(3, "outdated packet", "superseded");
    expect(current()).toMatchObject({ epoch: "replacement", cursor: { startSeq: 2, endSeq: 2 } });
    expect(output()).toBe("new epoch");
  });

  test("a nonoverlapping tail response replaces stale cached rows after reconnect", () => {
    const window = { minSeq: 1, maxSeq: 500, nextSeq: 501 };
    applyPage([assistant(100, 100, "stale tail")], { hasOlder: true, window });
    applyPage([assistant(401, 401, "authoritative tail")], { hasOlder: true, window });
    expect(current()?.cursor).toMatchObject({ startSeq: 401, endSeq: 401 });
    expect(output()).toBe("authoritative tail");
  });

  test("an overlapping projection reconciles partial live output without duplicating text", () => {
    applyPage([assistant(1, 2, "ab")]);
    live(3, "c");
    applyPage([assistant(1, 4, "abcd")], { direction: "after" });
    expect(output()).toBe("abcd");
    live(5, "e");
    expect(output()).toBe("abcde");
  });

  test("a delayed initial page keeps newer text received while it was in flight", () => {
    live(1, "a");
    live(2, "b");
    live(3, "c");
    applyPage([assistant(1, 2, "ab")]);
    applyPage([assistant(1, 3, "abc")]);
    expect(output()).toBe("abc");
    expect(current()?.needsRefresh).toBe(false);
  });

  test("the first source sequence keeps a completed tool before the text it preceded", () => {
    applyPage([
      {
        seq: 5,
        seqStart: 1,
        seqEnd: 5,
        sourceSeqRanges: [
          { startSeq: 1, endSeq: 1 },
          { startSeq: 5, endSeq: 5 },
        ],
        timestamp: time(5),
        item: {
          type: "tool_call",
          name: "shell",
          callId: "run-tests",
          status: "completed",
          error: null,
          detail: { type: "plain_text", label: "a step" },
        },
      },
      assistant(2, 4, "Checks passed"),
    ]);
    const view = current();
    expect([...(view?.tail ?? []), ...(view?.head ?? [])].map(({ kind }) => kind)).toEqual([
      "tool_call",
      "assistant_message",
    ]);
  });

  test("cumulative tool updates store only their projected row and final sequence", () => {
    for (let seq = 1; seq <= 2_000; seq++) {
      live(seq, {
        type: "tool_call",
        name: "Task",
        callId: "stable",
        status: "running",
        error: null,
        detail: { type: "sub_agent", description: "Review", log: "x".repeat(seq * 128) },
      });
    }
    const view = current();
    expect((view?.tail.length ?? 0) + (view?.head.length ?? 0)).toBe(1);
    expect(view?.lastSeq).toBe(2_000);
    expect(JSON.stringify(view).length).toBeLessThan(1_000_000);
  });
});

describe("recovering child history over the Host connection", () => {
  const readOlder = (client: Client) =>
    loadOlderProviderSubagentTimeline({ ...address, client, limit: 100 });

  test("loading older rows completes only after the response is applied", async () => {
    applyPage([assistant(2, 2, "second")], { hasOlder: true });
    let deliver: (page: Page) => void = () => undefined;
    const pending = new Promise<Page>((resolve) => {
      deliver = resolve;
    });
    const done = vi.fn();
    const request = readOlder({ fetchProviderSubagentTimeline: () => pending }).then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    deliver(page([assistant(1, 1, "first ")], { direction: "before" }));
    await request;
    expect(done).toHaveBeenCalledWith(true);
    expect(current()?.cursor?.startSeq).toBe(1);
  });

  test("a bounded older request allows the reader to rearm after timeout", async () => {
    vi.useFakeTimers();
    applyPage([assistant(2, 2, "second")], { hasOlder: true });
    const waits: (number | undefined)[] = [];
    const client: Client = {
      fetchProviderSubagentTimeline(_agent, _child, { timeout } = {}) {
        waits.push(timeout);
        return new Promise<Page>((_resolve, reject) => {
          setTimeout(() => reject(new Error("timeout")), timeout);
        });
      },
    };
    const paging = createOlderPaging({
      visible: true,
      read: () => ({
        fromStart: 0,
        underfilled: true,
        hasOlder: true,
        loadingOlder: false,
        ready: true,
        progress: "active:2",
      }),
      load: () => readOlder(client).catch(() => false),
      changed: () => undefined,
      paint: () => undefined,
    });
    try {
      paging.check();
      expect(waits).toEqual([10_000]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(paging.state.status).toBe("failed");
      paging.rearm();
      expect(waits).toEqual([10_000, 10_000]);
      expect(paging.state.status).toBe("asking");
    } finally {
      paging.dispose();
      await vi.runAllTimersAsync();
    }
  });

  test.each([false, true])(
    "recovers a live sequence gap with an intervening disconnect %s",
    async (disconnect) => {
      const initial = page([assistant(1, 1, "a")]);
      const recovery = page([assistant(1, disconnect ? 4 : 3, disconnect ? "abcd" : "abc")]);
      const fetch = vi.fn<Client["fetchProviderSubagentTimeline"]>().mockResolvedValueOnce(initial);
      if (disconnect) fetch.mockRejectedValueOnce(new PaneConnectionError("socket closed"));
      fetch.mockResolvedValue(recovery);
      const reportError = vi.fn();
      const stop = observeProviderSubagentTimeline({
        ...address,
        limit: 100,
        client: { fetchProviderSubagentTimeline: fetch },
        reportError,
      });
      try {
        await expect.poll(() => current()?.cursor?.endSeq).toBe(1);
        live(3, "c");
        if (disconnect) {
          await expect.poll(() => fetch.mock.calls.length).toBe(2);
          expect(current()?.needsRefresh).toBe(true);
          live(4, "d");
        }
        await expect.poll(output).toBe(disconnect ? "abcd" : "abc");
        expect(current()?.needsRefresh).toBe(false);
      } finally {
        stop();
      }
      live(7, "ignored by observer");
      await Promise.resolve();
      expect(fetch).toHaveBeenCalledTimes(disconnect ? 3 : 2);
      expect(reportError).not.toHaveBeenCalled();
    },
  );

  test("tells the reader when a child history page fails unexpectedly", async () => {
    const error = new TypeError("Invalid projected packet");
    const reportError = vi.fn();
    const stop = observeProviderSubagentTimeline({
      ...address,
      limit: 100,
      reportError,
      client: {
        fetchProviderSubagentTimeline: async () => {
          throw error;
        },
      },
    });
    try {
      await expect.poll(() => reportError.mock.calls.flat()).toEqual([error]);
    } finally {
      stop();
    }
  });
});
