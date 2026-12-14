import { FileWatches } from "@stoa/agent-core/file-watches";
import type { FileVersion } from "@stoa/agent-protocol/pane-wire";
import { expect, test, vi } from "vitest";

const TARGET = { cwd: "/work", path: "a.txt" };
const version = (revision: string): FileVersion => ({
  status: "ready",
  ...TARGET,
  size: 1,
  modifiedAt: "2026-11-22T00:00:00.000Z",
  revision,
});
const settle = () => new Promise<void>((done) => setTimeout(done, 0));

/** A Host that answers each watch it is asked for with the version the test gives. */
function hostWatches() {
  const asked: { id: string; answer(initial: FileVersion): void; fail(cause: unknown): void }[] =
    [];
  const closed: string[] = [];
  const watches = new FileWatches({
    open: (_target, id, answered) =>
      new Promise((resolve, reject) => {
        asked.push({
          id,
          answer: (initial) => {
            answered(initial);
            resolve(undefined);
          },
          fail: reject,
        });
      }),
    close: async (id) => {
      closed.push(id);
    },
  });
  return { watches, asked, closed };
}

test("a watch waits for a connection, starts at the Host's answer and hears its reports", async () => {
  const { watches, asked } = hostWatches();
  const changed = vi.fn();
  const watching = watches.subscribe(TARGET, changed);
  await settle();
  expect(asked).toEqual([]);
  watches.connect();
  asked[0]?.answer(version("1"));
  const watch = await watching;
  expect(watch.initial).toEqual(version("1"));
  watches.receive(asked[0]?.id ?? "", version("2"));
  expect(changed).toHaveBeenCalledWith(version("2"));
  expect(watch.initial).toEqual(version("2"));
});

test("after a reconnect a watch subscribes under a new ID and reports the version it finds", async () => {
  const { watches, asked } = hostWatches();
  const changed = vi.fn();
  watches.connect();
  const watching = watches.subscribe(TARGET, changed);
  asked[0]?.answer(version("1"));
  await watching;
  watches.disconnect();
  watches.receive(asked[0]?.id ?? "", version("stale"));
  watches.connect();
  expect(asked[1]?.id).not.toBe(asked[0]?.id);
  asked[1]?.answer(version("3"));
  expect(changed.mock.calls).toEqual([[version("3")]]);
});

test("an answer meant for a lost connection is ignored", async () => {
  const { watches, asked } = hostWatches();
  const changed = vi.fn();
  watches.connect();
  void watches.subscribe(TARGET, changed);
  watches.disconnect();
  asked[0]?.answer(version("old"));
  watches.connect();
  asked[1]?.answer(version("new"));
  await settle();
  expect(changed).not.toHaveBeenCalled();
});

test("ending a watch, or aborting it, closes it on the Host once", async () => {
  const { watches, asked, closed } = hostWatches();
  watches.connect();
  const watching = watches.subscribe(TARGET, () => {});
  asked[0]?.answer(version("1"));
  const watch = await watching;
  await Promise.all([watch.unsubscribe(), watch.unsubscribe()]);
  expect(closed).toEqual([asked[0]?.id]);

  const abort = new AbortController();
  const aborted = watches.subscribe({ ...TARGET, signal: abort.signal }, () => {});
  abort.abort();
  await expect(aborted).rejects.toThrow("파일 구독이 끝났습니다.");
  asked[1]?.answer(version("2"));
  await settle();
  expect(closed).toEqual([asked[0]?.id, asked[1]?.id]);
});

test("a watch the Host refuses fails", async () => {
  const { watches, asked } = hostWatches();
  watches.connect();
  const watching = watches.subscribe(TARGET, () => {});
  asked[0]?.fail(new Error("EACCES"));
  await expect(watching).rejects.toThrow("EACCES");
});
