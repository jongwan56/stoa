import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { layoutConversationWindow } from "@stoa/agent-core/conversation-window";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";

/** V8's collector, which Node only hands out while the flag is on. */
const collect = (() => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  setFlagsFromString("--no-expose-gc");
  return gc;
})();

/** Lets pending tasks finish and collects, a few times over so weak references clear. */
async function collectAll() {
  for (const _ of [1, 2, 3, 4]) {
    await new Promise((done) => setTimeout(done));
    collect();
  }
}

/** The windows a reader sees paging up `rows` from row `from`, one page of 24 at a time. */
function pageUp(rows: StreamItem[], from: number) {
  return Array.from({ length: 24 }, (_, page) => {
    const window = layoutConversationWindow({
      tail: rows,
      head: [],
      compact: false,
      running: false,
      runningSince: null,
      historyStart: from - page * 24,
    });
    return new WeakRef(window.history);
  });
}

const alive = (windows: WeakRef<StreamItem[]>[]) => windows.filter((window) => window.deref());

test("reading up a long conversation keeps only the window shown last, and none once the rows go", async () => {
  let rows: StreamItem[] = Array.from({ length: 800 }, (_, n) => ({
    kind: n % 2 ? "assistant_message" : "user_message",
    id: `line ${n}`,
    text: `Line ${n} of the log`,
    timestamp: new Date(20_000 + n),
  }));
  const first = pageUp(rows, 672);
  await collectAll();
  expect(alive(first)).toHaveLength(1);
  expect(alive(first)[0]).toBe(first.at(-1));

  const again = pageUp(rows, 696);
  await collectAll();
  expect(alive([...first, ...again])).toHaveLength(1);
  expect(alive(again)[0]).toBe(again.at(-1));

  rows = [];
  await collectAll();
  expect(alive([...first, ...again])).toEqual([]);
});
