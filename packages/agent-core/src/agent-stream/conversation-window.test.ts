import {
  layoutConversationWindow,
  webVirtualizationLimit,
} from "@stoa/agent-core/conversation-window";
import { recentRowCount, recentWindowStart } from "@stoa/agent-core/history-window";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { afterEach, expect, test, vi } from "vitest";

const at = new Date(6_000);

/** `count` exchanges: a question, with `work` a shell command, and its answer. */
function exchanges(count: number, work = false): StreamItem[] {
  return Array.from({ length: count }, (_, n): StreamItem[] => [
    { kind: "user_message", id: `ask ${n}`, text: `Question ${n}`, timestamp: at },
    ...(work ? [shell(`run ${n}`)] : []),
    { kind: "assistant_message", id: `answer ${n}`, text: `Answer ${n}`, timestamp: at },
  ]).flat();
}

function shell(id: string): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp: at,
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls -la" },
      },
    },
  };
}

const limitKey = "__STOA_E2E_WEB_PARTIAL_VIRTUALIZATION_THRESHOLD";
const recentKey = "__STOA_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS";
afterEach(() => vi.unstubAllGlobals());

test("the recent window widens back to the start of the turn it would cut", () => {
  const rows = exchanges(30, true);
  // 50 rows back lands on a command; its question starts the window.
  expect(rows[recentWindowStart(rows, 50)]?.id).toBe("ask 13");
  expect(recentWindowStart(rows, 90)).toBe(0);
  expect(recentWindowStart(rows, 200)).toBe(0);
});

test("rows of another turn ID start their own turn even without a prompt", () => {
  const asked = exchanges(1).map((row) => ({ ...row, turnId: "asked" }));
  const woke = [shell("wake"), ...exchanges(1)].map((row) => ({ ...row, turnId: "woke" }));
  expect(recentWindowStart([...asked, ...woke], 1)).toBe(asked.length);
});

test("a long history on a wide layout keeps its newest whole turns drawn", () => {
  vi.stubGlobal(limitKey, 50);
  vi.stubGlobal(recentKey, 50);
  const tail = exchanges(30);
  const { segments } = layoutConversationWindow({
    tail,
    head: [],
    compact: false,
    running: false,
    runningSince: null,
  });
  expect(segments.historyMounted).toHaveLength(50);
  expect(segments.historyMounted[0]?.id).toBe("ask 5");
  expect([...segments.historyVirtualized, ...segments.historyMounted]).toEqual(tail);
});

test("a test fixture's window sizes count in whole rows; others leave the defaults", () => {
  const sizes = () => [webVirtualizationLimit(), recentRowCount()];
  vi.stubGlobal(limitKey, 0);
  vi.stubGlobal(recentKey, "12");
  expect(sizes()).toEqual([100, 20]);
  vi.stubGlobal(limitKey, -2);
  vi.stubGlobal(recentKey, Number.POSITIVE_INFINITY);
  expect(sizes()).toEqual([100, 20]);
  vi.stubGlobal(limitKey, 8.8);
  vi.stubGlobal(recentKey, 3);
  expect(sizes()).toEqual([8, 3]);
});
