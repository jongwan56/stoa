import { createOlderPaging, type PagingView } from "@stoa/agent-core/viewport-paging";
import { afterEach, describe, expect, test, vi } from "vitest";

const ready: PagingView = {
  fromStart: 0,
  underfilled: true,
  hasOlder: true,
  loadingOlder: false,
  ready: true,
  progress: "native:20",
};
const disposals: (() => void)[] = [];
const idle = { status: "idle", visible: true };

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
});

function feed(visible = false) {
  let viewport: PagingView | null = ready;
  const respond: ((changed: boolean) => void)[] = [];
  const frame = vi.fn();
  const schedule = createOlderPaging({
    visible,
    read: () => viewport,
    load() {
      return new Promise<boolean>((done) => respond.push(done));
    },
    changed: () => undefined,
    paint: frame,
  });
  disposals.push(schedule.dispose);

  return {
    schedule,
    frame,
    count: () => respond.length,
    display(next: Partial<PagingView> | null = {}) {
      viewport = next ? { ...(viewport ?? ready), ...next } : null;
      schedule.check();
    },
    async finish(index: number, changed: boolean) {
      const reply = respond[index];
      if (!reply) throw new Error(`Host did not receive request ${index + 1}`);
      reply(changed);
      await Promise.resolve();
    },
  };
}

describe("older native pages", () => {
  test.each(["paint first", "receipt first"])(
    "waits for both the recorded cursor and the RPC receipt (%s)",
    async (ordering) => {
      const sample = feed();
      sample.display();
      if (ordering === "paint first") sample.display({ progress: "native:10" });
      else await sample.finish(0, true);
      expect(sample.frame).not.toHaveBeenCalled();

      if (ordering === "paint first") await sample.finish(0, true);
      else sample.display({ progress: "native:10" });
      expect(sample.frame).toHaveBeenCalledTimes(1);
      expect(sample.schedule.state.visible).toBe(false);
      sample.display({ underfilled: false });
      sample.schedule.painted();
      expect(sample.schedule.state).toEqual(idle);
    },
  );

  test.each(["opening", "already visible", "revealed from cache"])(
    "fills short pages and shows the transcript when there is no earlier page (%s)",
    async (mode) => {
      const sample = feed(mode === "already visible");
      if (mode === "revealed from cache") sample.schedule.reveal();
      sample.display();
      expect(sample.schedule.state.visible).toBe(mode !== "opening");
      sample.display({ progress: "native:10" });
      await sample.finish(0, true);
      sample.schedule.painted();
      expect(sample.count()).toBe(2);
      sample.display({ hasOlder: false });
      await sample.finish(1, true);
      expect(sample.schedule.state).toEqual(idle);
    },
  );

  test("doesn't replace a full visible page until the reader asks to go earlier", () => {
    const sample = feed();
    sample.display({ underfilled: false, ready: false });
    sample.schedule.rearm();
    expect(sample.count()).toBe(0);
    sample.display({ ready: true });
    expect(sample.count()).toBe(1);
  });

  test("after a page changes the anchored reading position, keeps the next load at the top", async () => {
    const sample = feed(true);
    sample.display({ underfilled: false });
    expect(sample.count()).toBe(0);
    sample.schedule.rearm();
    sample.display({ progress: "native:10", fromStart: 300 });
    await sample.finish(0, true);
    sample.schedule.painted();
    expect(sample.count()).toBe(1);
    sample.display({ fromStart: 0 });
    expect(sample.count()).toBe(2);
  });

  test("begins only when active history, its cursor and the lack of another load are known", () => {
    const sample = feed();
    sample.display({ ready: false, progress: null });
    sample.display({ ready: true, loadingOlder: true });
    sample.display({ loadingOlder: false });
    expect(sample.count()).toBe(0);
    sample.display({ progress: "native:20" });
    expect(sample.count()).toBe(1);
  });

  test("history with no older page starts visible without offering a retry", () => {
    const sample = feed();
    sample.display({ hasOlder: false });
    expect(sample.count()).toBe(0);
    expect(sample.schedule.state).toEqual(idle);
  });
});

describe("delayed, exhausted or hidden requests", () => {
  test("a page with no cursor progress is timed out rather than retried automatically", async () => {
    vi.useFakeTimers();
    const sample = feed();
    sample.display();
    await sample.finish(0, true);
    sample.display();
    expect(sample.count()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sample.schedule.state).toEqual({ status: "failed", visible: true });
  });

  test("the reader can retry a timed-out request without accepting its late response", async () => {
    vi.useFakeTimers();
    const sample = feed();
    sample.display();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sample.schedule.state).toEqual({ status: "failed", visible: true });

    sample.schedule.rearm();
    expect(sample.count()).toBe(2);
    await sample.finish(0, true);
    expect(sample.frame).not.toHaveBeenCalled();
    expect(sample.schedule.state.status).toBe("asking");
    await sample.finish(1, false);
    expect(sample.schedule.state.status).toBe("failed");
  });

  test("holds a prepared page until the Pane can commit its geometry", async () => {
    const sample = feed();
    sample.display();
    sample.display({ progress: "native:10" });
    await sample.finish(0, true);
    sample.display({ ready: false });
    sample.schedule.painted();
    expect(sample.schedule.state.status).toBe("painting");
    expect(sample.count()).toBe(1);
    sample.display({ ready: true, underfilled: false });
    sample.schedule.painted();
    expect(sample.schedule.state).toEqual(idle);
  });

  test.each([null, { ready: false }])(
    "an inactive viewport cannot expire a completed page (%j)",
    async (hidden) => {
      vi.useFakeTimers();
      const sample = feed();
      sample.display();
      sample.display(hidden);
      await sample.finish(0, true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sample.schedule.state.status).toBe("asking");

      sample.display({ ...ready, progress: "native:10" });
      expect(sample.schedule.state.status).toBe("painting");
      sample.display(hidden);
      sample.schedule.painted();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sample.schedule.state.status).toBe("painting");

      sample.display({ ...ready, progress: "native:10" });
      sample.schedule.painted();
      expect(sample.count()).toBe(2);
      expect(sample.schedule.state.status).toBe("asking");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sample.schedule.state.status).toBe("failed");
    },
  );
});
