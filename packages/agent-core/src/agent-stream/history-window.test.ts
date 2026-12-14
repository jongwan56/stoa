import { createHistoryWindow } from "@stoa/agent-core/history-window";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { signal } from "@stoa/view/reactive";
import { afterEach, expect, test, vi } from "vitest";

const windowSize = "__STOA_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS";
afterEach(() => vi.unstubAllGlobals());

/** A request and its reply, `turns` times over. */
function turns(...names: string[]): StreamItem[] {
  const timestamp = new Date(3_000);
  return names.flatMap((name) => [
    { kind: "user_message", id: `${name}?`, text: `Ask ${name}`, timestamp },
    { kind: "assistant_message", id: `${name}!`, text: `Answer ${name}`, timestamp },
  ]);
}

function open(rows: StreamItem[]) {
  const items = signal(rows);
  const askHost = vi.fn(async () => true);
  const window = createHistoryWindow({ items, loadRemoteOlder: askHost });
  return { items, askHost, window, first: () => items()[window.start()]?.id };
}

test("a conversation opens on its last twenty rows, whole turns, without asking the Host", () => {
  const names = Array.from({ length: 15 }, (_, index) => `t${index}`);
  const { items, window, askHost } = open(turns(...names));
  expect(items().length - window.start()).toBe(20);
  expect(window.hasLocalHistory()).toBe(true);
  expect(askHost).not.toHaveBeenCalled();
});

test("reading up shows what the Pane holds before asking the Host for more", async () => {
  vi.stubGlobal(windowSize, 2);
  const { window, askHost, first } = open(turns("old", "new"));
  expect(first()).toBe("new?");
  await expect(window.loadOlder()).resolves.toBe(true);
  expect(window.start()).toBe(0);
  expect(askHost).not.toHaveBeenCalled();
  await window.loadOlder();
  expect(askHost).toHaveBeenCalledTimes(1);
});

test("a message above the window is shown from its turn; one shown or unknown is not", () => {
  vi.stubGlobal(windowSize, 2);
  const { window, first } = open(turns("a", "b", "c"));
  expect(window.revealLoadedHistory("unknown")).toBe(false);
  expect(window.revealLoadedHistory("c!")).toBe(false);
  expect(window.revealLoadedHistory("a!")).toBe(true);
  expect(first()).toBe("a?");
});

test("the window keeps its first row through older pages and new replies, until it is gone", () => {
  vi.stubGlobal(windowSize, 2);
  const { items, window, first } = open(turns("first", "second"));
  expect(first()).toBe("second?");
  items.set([...turns("earlier"), ...items()]);
  expect(window.start()).toBe(4);
  items.set([...items(), ...turns("newest")]);
  expect(first()).toBe("second?");
  // A replaced transcript opens on its own recent rows.
  items.set(turns("branch", "rewritten", "last"));
  expect(first()).toBe("last?");
});

test("a transcript that empties shows every row that arrives after", () => {
  vi.stubGlobal(windowSize, 2);
  const { items, window } = open(turns("one", "two"));
  expect(window.start()).toBe(2);
  items.set([]);
  expect(window.start()).toBe(0);
  items.set(turns("x", "y", "z"));
  expect(window.start()).toBe(0);
});
