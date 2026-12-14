import { COMMANDS_FRESH_FOR, commandCatalogKey } from "@stoa/agent-core/command-catalog-cache";
import {
  action,
  createResourceCache,
  type ReaderOptions,
  type ResourceOptions,
  resource,
  resourceKeyId,
} from "@stoa/agent-core/resource";
import { root, signal } from "@stoa/view/reactive";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A load the test answers by hand, counting how often it started. */
function host<T>() {
  const calls: { resolve(value: T): void; reject(error: Error): void; signal: AbortSignal }[] = [];
  const load = vi.fn(
    (signal: AbortSignal) =>
      new Promise<T>((resolve, reject) => calls.push({ resolve, reject, signal })),
  );
  return {
    load,
    calls,
    async answer(value: T, index = calls.length - 1) {
      calls[index]?.resolve(value);
      await vi.advanceTimersByTimeAsync(0);
    },
    async fail(message: string, index = calls.length - 1) {
      calls[index]?.reject(new Error(message));
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

test("readers of one key share a load and see it arrive", async () => {
  const cache = createResourceCache();
  const commands = host<string[]>();
  const options = { key: ["commands", "host"], load: commands.load, freshFor: 60_000 };
  const left = cache.hold(() => options);
  const right = cache.hold(() => options);
  expect(commands.load).toHaveBeenCalledTimes(1);
  expect(cache.read(options.key)).toMatchObject({ status: "pending", loading: true });

  await commands.answer(["/review"]);
  expect(cache.read(options.key)).toEqual({
    data: ["/review"],
    error: null,
    status: "success",
    loading: false,
  });
  const third = cache.hold(() => options);
  expect(commands.load).toHaveBeenCalledTimes(1);
  for (const release of [left, right, third]) release();
});

test("an aged value loads again for a new reader and stays shown through a failed refresh", async () => {
  const cache = createResourceCache();
  const commands = host<string[]>();
  const options = { key: ["commands"], load: commands.load, freshFor: 1000 };
  cache.hold(() => options)();
  await commands.answer(["/review"]);

  await vi.advanceTimersByTimeAsync(1000);
  const release = cache.hold(() => options);
  expect(commands.load).toHaveBeenCalledTimes(2);
  expect(cache.read(options.key)).toMatchObject({ data: ["/review"], loading: true });
  await commands.fail("Host disconnected");
  expect(cache.read(options.key)).toMatchObject({
    data: ["/review"],
    status: "error",
    error: new Error("Host disconnected"),
    loading: false,
  });
  release();
});

test("a reader that may not load keeps the entry and loads once it may", async () => {
  const cache = createResourceCache();
  const settings = host<number>();
  let enabled = false;
  const options = () => ({ key: ["settings"], load: settings.load, enabled });
  const waiting = cache.hold(options);
  expect(settings.load).not.toHaveBeenCalled();
  enabled = true;
  const ready = cache.hold(options);
  expect(settings.load).toHaveBeenCalledTimes(1);
  waiting();
  ready();
});

test("an entry stays a while after its last reader and goes once its load settles", async () => {
  const cache = createResourceCache();
  const catalog = host<string>();
  const options = { key: ["catalog", "pane"], load: catalog.load, keepFor: 5000 };
  cache.hold(() => options)();
  await vi.advanceTimersByTimeAsync(5000);
  expect(cache.size).toBe(1);
  await catalog.answer("models");
  expect(cache.size).toBe(1);
  await vi.advanceTimersByTimeAsync(4999);
  expect(cache.peek(options.key)).toBe("models");
  await vi.advanceTimersByTimeAsync(1);
  expect(cache.size).toBe(0);
  expect(cache.read(options.key).status).toBe("pending");
});

test("a reader that replaces another in the same turn keeps an entry that goes at once", async () => {
  const cache = createResourceCache();
  const image = host<string>();
  const options = { key: ["image"], load: image.load, keepFor: 0, freshFor: Infinity };
  const first = cache.hold(() => options);
  await image.answer("decoded");
  first();
  const second = cache.hold(() => options);
  await vi.advanceTimersByTimeAsync(10);
  expect(cache.peek(options.key)).toBe("decoded");
  expect(image.load).toHaveBeenCalledTimes(1);
  second();
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.size).toBe(0);
});

test("invalidating a prefix reloads what is read now and the rest when next read", async () => {
  const cache = createResourceCache();
  const read = host<string>();
  const unread = host<string>();
  const other = host<string>();
  const shown = { key: ["commands", "west", "session", "a"], load: read.load, freshFor: Infinity };
  const hidden = { key: ["commands", "west", "draft"], load: unread.load, freshFor: Infinity };
  const elsewhere = { key: ["commands", "east"], load: other.load, freshFor: Infinity };
  const holds = [cache.hold(() => shown), cache.hold(() => elsewhere)];
  cache.hold(() => hidden)();
  await Promise.all([read.answer("a"), unread.answer("draft"), other.answer("east")]);

  const done = cache.invalidate(["commands", "west"]);
  expect(read.load).toHaveBeenCalledTimes(2);
  expect(unread.load).toHaveBeenCalledTimes(1);
  expect(other.load).toHaveBeenCalledTimes(1);
  await read.answer("a2");
  await done;
  expect(cache.peek(shown.key)).toBe("a2");

  holds.push(cache.hold(() => hidden));
  expect(unread.load).toHaveBeenCalledTimes(2);
  for (const release of holds) release();
});

test("invalidating can keep to the keys a filter picks", async () => {
  const cache = createResourceCache();
  const loads = host<string>();
  const keys = [
    ["catalog", "pane", null],
    ["catalog", "pane", "/repo"],
  ];
  const holds = keys.map((key) =>
    cache.hold(() => ({ key, load: loads.load, freshFor: Infinity })),
  );
  await loads.answer("a", 0);
  await loads.answer("b", 1);
  void cache.invalidate(["catalog", "pane"], (key) => key[2] !== null);
  expect(loads.load).toHaveBeenCalledTimes(3);
  expect(loads.calls.length).toBe(3);
  for (const release of holds) release();
});

test("resetting forgets the value and failure and loads again", async () => {
  const cache = createResourceCache();
  const commands = host<string[]>();
  const options = { key: ["commands"], load: commands.load };
  const release = cache.hold(() => options);
  await commands.fail("offline");
  cache.reset(options.key);
  expect(cache.read(options.key)).toMatchObject({
    data: undefined,
    error: null,
    status: "pending",
    loading: true,
  });
  await commands.answer(["/review"]);
  expect(cache.peek(options.key)).toEqual(["/review"]);
  release();
});

test("a failed load tries again after the waits it names before reporting", async () => {
  const cache = createResourceCache();
  const commands = host<string[]>();
  const wait = vi.fn((failures: number) => 1000 * 2 ** failures);
  const release = cache.hold(() => ({
    key: ["commands"],
    load: commands.load,
    retry: { times: 2, wait },
  }));
  await commands.fail("busy");
  expect(cache.read(["commands"]).status).toBe("pending");
  await vi.advanceTimersByTimeAsync(1000);
  await commands.fail("busy");
  await vi.advanceTimersByTimeAsync(2000);
  await commands.fail("still busy");
  expect(wait.mock.calls).toEqual([[0], [1]]);
  expect(commands.load).toHaveBeenCalledTimes(3);
  expect(cache.read(["commands"])).toMatchObject({
    status: "error",
    error: new Error("still busy"),
  });
  release();
});

test("fetching gives a current value without loading, and a fresh fetch replaces a running load", async () => {
  const cache = createResourceCache();
  const link = host<string>();
  const options = { key: ["link"], load: link.load, freshFor: Infinity };
  const first = cache.fetch(options);
  const fresh = cache.fetch(options, { fresh: true });
  expect(link.calls[0]?.signal.aborted).toBe(true);
  await link.answer("new", 1);
  await link.answer("old", 0);
  await expect(fresh).resolves.toBe("new");
  await expect(first).resolves.toBe("old");
  expect(cache.peek(options.key)).toBe("new");
  await expect(cache.fetch(options)).resolves.toBe("new");
  expect(link.load).toHaveBeenCalledTimes(2);
});

test("a reader that asks loads on every start, even while the value is current", async () => {
  const cache = createResourceCache();
  const controls = host<string>();
  const options = { key: ["controls"], load: controls.load, freshFor: 60_000, reloadOnRead: true };
  cache.hold(() => options)();
  await controls.answer("first");
  cache.hold(() => options)();
  expect(controls.load).toHaveBeenCalledTimes(2);
});

test("showing the page again or a returning network refreshes aged values being read", async () => {
  const cache = createResourceCache();
  const files = host<string>();
  const unread = host<string>();
  const current = host<string>();
  const holds = [
    cache.hold(() => ({ key: ["files"], load: files.load })),
    cache.hold(() => ({ key: ["settings"], load: current.load, freshFor: Infinity })),
  ];
  cache.hold(() => ({ key: ["unread"], load: unread.load }))();
  await Promise.all([files.answer("a"), current.answer("b"), unread.answer("c")]);
  cache.refreshOnReturn("shown");
  expect(files.load).toHaveBeenCalledTimes(2);
  await files.answer("a");
  cache.refreshOnReturn("reconnected");
  expect(files.load).toHaveBeenCalledTimes(3);
  expect(current.load).toHaveBeenCalledTimes(1);
  expect(unread.load).toHaveBeenCalledTimes(1);
  for (const release of holds) release();
});

test("an aged command catalog waits for a reader when the page is shown, but reloads when the network returns", async () => {
  const cache = createResourceCache();
  const commands = host<string[]>();
  const catalog = {
    key: commandCatalogKey({ serverId: "host", agentId: "session" }),
    load: commands.load,
    freshFor: COMMANDS_FRESH_FOR,
    refreshOnShow: false,
  };
  const release = cache.hold(() => catalog);
  await commands.answer(["/review"]);
  await vi.advanceTimersByTimeAsync(COMMANDS_FRESH_FOR);
  cache.refreshOnReturn("shown");
  expect(commands.load).toHaveBeenCalledTimes(1);
  cache.refreshOnReturn("reconnected");
  expect(commands.load).toHaveBeenCalledTimes(2);
  expect(cache.read(catalog.key)).toMatchObject({ data: ["/review"], loading: true });
  release();
});

test("a named entry being read reloads only when its value has aged", async () => {
  const cache = createResourceCache();
  const catalog = host<string>();
  const options = { key: ["catalog"], load: catalog.load, freshFor: 1000 };
  const release = cache.hold(() => options);
  await catalog.answer("models");
  cache.refreshStale(options.key);
  expect(catalog.load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  cache.refreshStale(options.key);
  expect(catalog.load).toHaveBeenCalledTimes(2);
  release();
});

test("a reload that brings the same data keeps the value readers hold", async () => {
  const cache = createResourceCache();
  const catalog = host<{ entries: { provider: string }[] }>();
  const options = { key: ["catalog"], load: catalog.load };
  const release = cache.hold(() => options);
  await catalog.answer({ entries: [{ provider: "claude" }] });
  const first = cache.peek(options.key);
  void cache.reload(options.key);
  await catalog.answer({ entries: [{ provider: "claude" }] });
  expect(cache.peek(options.key)).toBe(first);
  void cache.reload(options.key);
  await catalog.answer({ entries: [{ provider: "codex" }] });
  expect(cache.peek(options.key)).toEqual({ entries: [{ provider: "codex" }] });
  release();
});

test("a set value reads as loaded", () => {
  const cache = createResourceCache();
  cache.set(["settings"], { vim: true });
  expect(cache.read(["settings"])).toMatchObject({ data: { vim: true }, status: "success" });
});

test("keys match by value, whatever order an object's fields come in", () => {
  expect(resourceKeyId(["draft", { model: "a", mode: "b" }])).toBe(
    resourceKeyId(["draft", { mode: "b", model: "a" }]),
  );
  expect(resourceKeyId(["a", null])).not.toBe(resourceKeyId(["a", "null"]));
});

test("a scope's resource follows its key, keeps the previous list while asked, and lets go", async () => {
  const cache = createResourceCache();
  const files = host<string[]>();
  const query = signal("rea");
  const options = (): ReaderOptions<string[]> => ({
    key: ["files", query()],
    load: files.load,
    keepPrevious: true,
  });
  const { list, dispose } = root((dispose) => ({ list: resource(cache, options), dispose }));
  expect(list.status()).toBe("pending");
  await files.answer(["README.md", "read.ts"]);
  expect(list.data()).toEqual(["README.md", "read.ts"]);

  query.set("read.");
  expect(files.load).toHaveBeenCalledTimes(2);
  expect(list()).toMatchObject({
    data: ["README.md", "read.ts"],
    status: "success",
    loading: true,
  });
  await files.answer(["read.ts"]);
  expect(list.data()).toEqual(["read.ts"]);

  dispose();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(cache.size).toBe(0);
});

test("a scope's resource that only observes reads the cache without loading it", () => {
  const cache = createResourceCache();
  cache.set(["link"], "/repo/README.md");
  const load = vi.fn(async () => "never");
  const read = root(() => resource(cache, () => ({ key: ["link"], load, observe: false })));
  expect(read.data()).toBe("/repo/README.md");
  expect(load).not.toHaveBeenCalled();
});

test("a scope's resource without keepPrevious shows a new key as pending", async () => {
  const cache = createResourceCache();
  const settings = host<string>();
  const key = signal("a");
  const options = (): ResourceOptions<string> => ({ key: [key()], load: settings.load });
  const read = root(() => resource(cache, options));
  await settings.answer("A");
  key.set("b");
  expect(read()).toMatchObject({ data: undefined, status: "pending" });
});

test("an action reports its latest call", async () => {
  let finish: (value: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const respond = action(
    (kind: string) =>
      new Promise<string>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        void kind;
      }),
  );
  expect(respond.state().status).toBe("idle");
  const first = respond("allow");
  expect(respond.state().status).toBe("pending");
  finish("done");
  await expect(first).resolves.toBe("done");
  expect(respond.state()).toEqual({ status: "success", error: null });
  const second = respond("deny");
  fail(new Error("timed out"));
  await expect(second).rejects.toThrow("timed out");
  expect(respond.state()).toEqual({ status: "error", error: new Error("timed out") });
});
