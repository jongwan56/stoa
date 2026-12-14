// @vitest-environment jsdom
/**
 * The conversation list in jsdom over a small layout of its own: rows are as tall as `layout`
 * says (by row and column width), older rows stand where their `translateY` puts them and the rest
 * stack below, and the list scrolls within its content. Resize observers report only when a test
 * says the layout changed, as a browser's would before its next paint.
 */
import type { ConversationEntry, ConversationList } from "@stoa/agent-core/stream-viewport";
import type { AssistantMessageItem, StreamItem } from "@stoa/agent-core/transcript";
import { type Child, readContext, root, signal, untrack } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AnswerPositionContext } from "../stream/answer-position";
import { mountView } from "../test-kit";
import { conversationTimeline } from "./thread-render";
import { type ConversationLanes, ConversationViewport } from "./viewport";

const LANE_TOP = 48;
const BOTTOM_PADDING = 16;

const message = (id: string): StreamItem => ({
  kind: "user_message",
  id,
  text: id,
  timestamp: new Date(9_000),
});
const ids = (prefix: string, count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => message(`${prefix}${from + index}`));

/** The heights rows are drawn at: by id, at any width unless `atWidth` says otherwise. */
const layout = {
  screen: 500,
  width: 800,
  rows: new Map<string, number>(),
  atWidth: new Map<number, Map<string, number>>(),
  height(id: string) {
    return this.atWidth.get(this.width)?.get(id) ?? this.rows.get(id) ?? 100;
  },
};

let list: HTMLElement;
let observers: { callback: ResizeObserverCallback; targets: Set<Element>; on: boolean }[] = [];

function laneParts() {
  const rowsBox = list.querySelector<HTMLElement>("[data-history-row-id]")?.parentElement;
  const spacer = rowsBox?.firstElementChild as HTMLElement | undefined;
  return { rowsBox, older: Number.parseFloat(spacer?.style.height ?? "0") || 0 };
}

/** Each row's top in content coordinates. */
function rowTops(): Map<HTMLElement, number> {
  const tops = new Map<HTMLElement, number>();
  const { older } = laneParts();
  let flow = LANE_TOP + older;
  for (const row of list.querySelectorAll<HTMLElement>("[data-history-row-id]")) {
    const shift = /translateY\((-?[\d.]+)px\)/.exec(row.style.transform)?.[1];
    if (shift !== undefined) tops.set(row, LANE_TOP + Number(shift));
    else {
      tops.set(row, flow);
      flow += layout.height(row.dataset.historyRowId ?? "");
    }
  }
  return tops;
}

function contentHeight() {
  const { older } = laneParts();
  let flow = 0;
  for (const row of list.querySelectorAll<HTMLElement>("[data-history-row-id]:not([data-index])"))
    flow += layout.height(row.dataset.historyRowId ?? "");
  return LANE_TOP + older + flow + BOTTOM_PADDING;
}

const box = (top: number, height: number, width = layout.width) =>
  ({ top, height, bottom: top + height, left: 0, right: width, width, x: 0, y: top }) as DOMRect;

function slackHeight() {
  const tail = list?.lastElementChild as HTMLElement | null | undefined;
  if (tail?.getAttribute("aria-hidden") !== "true") return 0;
  return Number.parseFloat(tail.style.height) || 0;
}

function installLayout(element: HTMLElement) {
  list = element;
  let top = 0;
  const totalHeight = () => contentHeight() + slackHeight();
  const limit = () => Math.max(0, totalHeight() - layout.screen);
  Object.defineProperties(list, {
    scrollTop: {
      configurable: true,
      // A list whose content shrinks scrolls up with it.
      get: () => Math.min(top, limit()),
      set: (value: number) => {
        top = Math.max(0, Math.min(value, limit()));
      },
    },
    scrollHeight: { configurable: true, get: () => Math.max(totalHeight(), layout.screen) },
    clientHeight: { configurable: true, get: () => layout.screen },
    clientWidth: { configurable: true, get: () => layout.width },
    scrollWidth: { configurable: true, get: () => layout.width },
    scrollTo: {
      configurable: true,
      value(this: HTMLElement, options: ScrollToOptions) {
        this.scrollTop = options.top ?? top;
      },
    },
  });
  const column = list.firstElementChild as HTMLElement | null;
  if (column) {
    Object.defineProperty(column, "offsetHeight", {
      configurable: true,
      get: () => contentHeight(),
    });
  }
}

beforeEach(() => {
  layout.screen = 500;
  layout.width = 800;
  layout.rows.clear();
  layout.atWidth.clear();
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private entry: (typeof observers)[number];
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set(), on: true };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.on = false;
        this.entry.targets.clear();
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this === list) return box(0, layout.screen);
    const scrolled = list?.scrollTop ?? 0;
    const id = this.dataset.historyRowId;
    if (id !== undefined) return box((rowTops().get(this) ?? 0) - scrolled, layout.height(id));
    if (list?.firstElementChild === this) return box(-scrolled, contentHeight());
    return box(0, 0);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The browser lays out what changed: observers report, then the microtasks after them run. */
async function resize() {
  await settled();
  for (const observer of observers.filter((entry) => entry.on))
    observer.callback(
      [...observer.targets].map((target) => ({ target }) as ResizeObserverEntry),
      {} as ResizeObserver,
    );
  await settled();
}
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function open(
  initial: Partial<ConversationLanes>,
  options: { compact?: boolean; streaming?: boolean } = {},
) {
  const lanes = signal<ConversationLanes>({
    historyVirtualized: [],
    historyMounted: [],
    liveHead: [],
    ...initial,
  });
  const shown = signal(true);
  const streaming = signal(options.streaming ?? false);
  const find = signal<string | null>(null);
  const nearEnd = vi.fn();
  const loadOlder = vi.fn(async () => false);
  let handle: ConversationList | undefined;
  const entry = signal<ConversationEntry | null>(null);
  const View = (): Child => (
    <ConversationViewport
      agentId={() => "agent"}
      lanes={lanes}
      row={(listed) => (
        <span data-position={readContext(AnswerPositionContext)}>{untrack(listed).row.id}</span>
      )}
      auxiliary={null}
      auxiliaryState={() => null}
      hasAuxiliary={() => false}
      empty={null}
      replacements={() => undefined}
      route={entry}
      authoritative={() => true}
      initiallyLoading={false}
      revealInitialHistory={() => undefined}
      hasOlder={() => false}
      loadingOlder={() => false}
      olderProgress={() => null}
      loadOlder={loadOlder}
      nearEnd={nearEnd}
      compact={() => options.compact ?? false}
      maxWidth={() => 800}
      findMessageId={find}
      shown={shown}
      streaming={streaming}
      handle={(next) => {
        handle = next;
      }}
    />
  );
  const view = mountView(View, null);
  const element = view.container.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (!element) throw new Error("The conversation list is not drawn");
  installLayout(element);
  return {
    view,
    lanes,
    shown,
    streaming,
    find,
    nearEnd,
    get handle() {
      if (!handle) throw new Error("The list gave no handle");
      return handle;
    },
    row: (id: string) => list.querySelector<HTMLElement>(`[data-history-row-id="${id}"]`),
    screenTop: (id: string) => {
      const row = list.querySelector<HTMLElement>(`[data-history-row-id="${id}"]`);
      return row ? row.getBoundingClientRect().top : null;
    },
    /** The reader scrolls up by `distance`, with the wheel. */
    async wheelUp(distance: number) {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -distance, bubbles: true }));
      list.scrollTop -= distance;
      list.dispatchEvent(new Event("scroll"));
      await settled();
    },
    async scrollTo(top: number) {
      list.scrollTop = top;
      list.dispatchEvent(new Event("scroll"));
      await settled();
    },
    end: () => Math.max(0, contentHeight() - layout.screen),
  };
}

const following = () => list.style.overflowAnchor === "auto";

test("a streaming answer updates its body and find without rebuilding the list", () => {
  root((dispose) => {
    const answer = (id: string, text: string): AssistantMessageItem => ({
      kind: "assistant_message",
      id,
      text,
      timestamp: null,
      turnId: "t",
    });
    const head = signal([answer("a", "one")]);
    const running = signal(true);
    const tail: StreamItem[] = [];
    const shown = signal(true);
    const timeline = conversationTimeline({
      head,
      tail: () => tail,
      shown,
      turn: () => ({ running: running(), stopping: false, turnId: null, startedAt: null }),
      compact: () => false,
      display: () => "collapseToolCalls",
      autoExpandReasoning: () => true,
      pages: () => ({
        hasOlder: false,
        isLoadingOlder: false,
        progressKey: null,
        onLoadOlder: () => false,
      }),
    });
    const first = timeline.lanes();
    const placement = timeline.placement("a", true);
    expect(placement?.phase).toBe("streaming");
    head.set([answer("a", "one two")]);
    expect(timeline.lanes()).toBe(first);
    expect(timeline.placement("a", true)).toBe(placement);
    expect(timeline.liveItems()[0]).toMatchObject({ text: "one two" });
    expect(timeline.findItems()[0]).toMatchObject({ text: "one two" });
    shown.set(false);
    expect(timeline.liveItems()[0]).toMatchObject({ text: "one two" });
    head.set([answer("a", "one two three")]);
    expect(timeline.liveItems()[0]).toMatchObject({ text: "one two" });
    shown.set(true);
    expect(timeline.liveItems()[0]).toMatchObject({ text: "one two three" });
    // A subagent's status can settle independently of its last timeline row.
    const last = {
      ...answer("a", "one two three four"),
      timestamp: new Date(4_000),
      timelineCursor: { epoch: "e", seq: 4 },
    };
    head.set([last]);
    expect(timeline.lanes()).toBe(first);
    running.set(false);
    expect(timeline.footer()?.items).toEqual([last]);
    expect(timeline.footer()?.timing?.endedAt).toEqual(last.timestamp);
    const late = { ...last, text: "one two three four five", timestamp: new Date(5_000) };
    head.set([late]);
    expect(timeline.footer()?.items).toEqual([late]);
    expect(timeline.footer()?.timing?.endedAt).toEqual(late.timestamp);
    head.set([answer("b", "replacement")]);
    expect(timeline.lanes().liveHead[0]?.id).toBe("b");
    head.set([]);
    expect(timeline.lanes().liveHead).toEqual([]);
    dispose();
  });
});

test("the list opens at its end and follows output while the reader is there", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  expect(list.scrollTop).toBe(conversation.end());
  expect(following()).toBe(true);

  conversation.lanes.set({ ...conversation.lanes(), liveHead: [message("streaming")] });
  layout.rows.set("streaming", 240);
  await resize();
  expect(list.scrollTop).toBe(conversation.end());
});

test("scrolling up leaves the end, and output then waits below the reader", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  const end = list.scrollTop;
  await conversation.wheelUp(400);
  expect(following()).toBe(false);
  expect(conversation.nearEnd).toHaveBeenLastCalledWith(false);

  conversation.lanes.set({ ...conversation.lanes(), liveHead: [message("later")] });
  await resize();
  expect(list.scrollTop).toBe(end - 400);

  // Coming back down to the end follows again.
  await conversation.scrollTo(conversation.end());
  expect(following()).toBe(true);
});

test("a live answer speeds up within one screen of the end and resumes pacing on return", async () => {
  const conversation = open({ historyMounted: ids("row", 30), liveHead: [message("answer")] });
  const position = () => conversation.row("answer")?.querySelector("span")?.dataset.position;
  await resize();
  expect(position()).toBe("visible");
  await conversation.wheelUp(800);
  expect(position()).toBe("far");
  await conversation.scrollTo(conversation.end() - 200);
  expect(position()).toBe("near");
  layout.rows.set("answer", 900);
  await resize();
  expect(position()).toBe("far");
  await conversation.scrollTo(conversation.end());
  expect(position()).toBe("visible");
});

test("a wheel's scroll that a busy page draws late still leaves the end", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  const now = performance.now();
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
  // The frames that bring the wheel's scroll take long to draw.
  await frame();
  await frame();
  await frame();
  vi.spyOn(performance, "now").mockReturnValue(now + 500);
  list.scrollTop -= 400;
  list.dispatchEvent(new Event("scroll"));
  await settled();
  expect(following()).toBe(false);
  expect(conversation.nearEnd).toHaveBeenLastCalledWith(false);
});

test("a move up the reader's input did not ask for keeps following the end", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  // The reader turns the wheel up and back down before the list moves.
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: 400, bubbles: true }));
  await conversation.scrollTo(conversation.end() - 200);
  expect(following()).toBe(true);

  // A sideways swipe asks nothing of the list either.
  await conversation.scrollTo(conversation.end());
  list.dispatchEvent(new WheelEvent("wheel", { deltaX: 300, deltaY: -20, bubbles: true }));
  await conversation.scrollTo(conversation.end() - 200);
  expect(following()).toBe(true);
});

test("a row above the reader that grows leaves the row being read where it was", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  await conversation.wheelUp(conversation.end() - 1000);
  const before = conversation.screenTop("row9");
  layout.rows.set("row2", 300);
  await resize();
  expect(conversation.screenTop("row9")).toBe(before);
  expect(list.scrollTop).toBe(1200);

  conversation.streaming.set(true);
  const other = conversation.row("row3");
  if (!other) throw new Error("Missing history row");
  const reads = vi.mocked(HTMLElement.prototype.getBoundingClientRect).mock.contexts;
  const start = reads.length;
  layout.rows.set("row19", 450);
  await resize();
  expect(reads.slice(start)).not.toContain(other);
  expect(conversation.screenTop("row9")).toBe(before);
  layout.rows.set("row2", 350);
  await resize();
  expect(conversation.screenTop("row9")).toBe(before);
  expect(list.scrollTop).toBe(1250);
});

test("a disclosure keeps the edge of its row it was pressed on, and the end follows again", async () => {
  const conversation = open({ historyMounted: ids("row", 20) });
  await resize();
  await conversation.wheelUp(conversation.end() - 1000);

  // A "show more" under its content keeps the row's bottom in place.
  const bottom = () => {
    const rect = conversation.row("row12")?.getBoundingClientRect();
    return rect ? rect.top + rect.height : null;
  };
  const shownBottom = bottom();
  conversation.handle.holdRow("row12", () => layout.rows.set("row12", 400), "bottom");
  await resize();
  expect(bottom()).toBe(shownBottom);

  // A header keeps the row's top in place while what it opens grows below.
  const top = conversation.screenTop("row13");
  conversation.handle.holdRow("row13", () => layout.rows.set("row13", 500), "top");
  await resize();
  expect(conversation.screenTop("row13")).toBe(top);

  // Closing the last row's disclosure at the end leaves the list at the end, following again.
  await conversation.scrollTo(conversation.end());
  conversation.handle.holdRow("row19", () => layout.rows.set("row19", 60), "top");
  expect(following()).toBe(false);
  await resize();
  expect(list.scrollTop).toBe(conversation.end());
  expect(following()).toBe(true);
});

test("an older page shown above the reader leaves the row being read where it was", async () => {
  const conversation = open({ historyMounted: ids("row", 20, 5) });
  await resize();
  await conversation.wheelUp(conversation.end() - 1000);
  const before = conversation.screenTop("row14");
  conversation.lanes.set({ ...conversation.lanes(), historyMounted: ids("row", 25) });
  await settled();
  const after = { top: conversation.screenTop("row14"), scrolled: list.scrollTop };
  expect(after).toEqual({ top: before, scrolled: 1500 });
});

test("older rows are drawn only near the reader, each where the heights above it put it", async () => {
  for (let index = 0; index < 300; index++) layout.rows.set(`old${index}`, 96);
  layout.rows.set("old1", 400);
  const conversation = open({
    historyVirtualized: ids("old", 300),
    historyMounted: ids("row", 20),
  });
  await resize();
  expect(list.id).toBe("agent-chat-scroll-web-dom-virtualized");
  const drawn = () => list.querySelectorAll("[data-index]").length;
  expect(drawn()).toBeLessThan(40);

  await conversation.wheelUp(list.scrollTop);
  await resize();
  expect(conversation.row("old0")).not.toBeNull();
  // old1 was measured at 400px, so old2 starts after it.
  expect(conversation.row("old2")?.style.transform).toBe("translateY(496px)");
  expect(drawn()).toBeLessThan(40);
});

test("a width change measures the older rows again and keeps the reader's place", async () => {
  for (let index = 0; index < 300; index++) layout.rows.set(`old${index}`, 96);
  const narrow = new Map<string, number>();
  for (let index = 0; index < 300; index++) narrow.set(`old${index}`, 150);
  layout.atWidth.set(400, narrow);
  const conversation = open({
    historyVirtualized: ids("old", 300),
    historyMounted: ids("row", 20),
  });
  await resize();
  await conversation.wheelUp(list.scrollTop - 96 * 150);
  await resize();
  // The row being read is the first one reaching past the top of the list.
  const reading = [...list.querySelectorAll<HTMLElement>("[data-index]")]
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .find((row) => row.getBoundingClientRect().bottom > 8);
  const id = reading?.dataset.historyRowId ?? "";
  const before = conversation.screenTop(id);

  layout.width = 400;
  await resize();
  expect(conversation.screenTop(id)).toBe(before);
});

test("a find match stays drawn wherever it is among the older rows", async () => {
  const conversation = open({
    historyVirtualized: ids("old", 300),
    historyMounted: ids("row", 20),
  });
  await resize();
  expect(conversation.row("old3")).toBeNull();
  conversation.find.set("old3");
  expect(conversation.row("old3")).not.toBeNull();
});

test("a message among older rows not drawn is brought to the top of the list", async () => {
  const conversation = open({
    historyVirtualized: ids("old", 300),
    historyMounted: ids("row", 20),
  });
  await resize();
  conversation.handle.showMessage("old40");
  list.dispatchEvent(new Event("scroll"));
  await resize();
  for (let count = 0; count < 4; count++) await frame();
  expect(conversation.screenTop("old40")).toBe(8);
  expect(following()).toBe(false);
});

test("a hidden list keeps its place, and lands at the end of what arrived if it followed", async () => {
  const conversation = open({ historyMounted: ids("row", 20) }, { compact: true });
  await resize();
  conversation.shown.set(false);
  // It stops watching its layout while hidden.
  expect(observers.every((observer) => !observer.on)).toBe(true);
  conversation.lanes.set({ ...conversation.lanes(), liveHead: [message("meanwhile")] });
  layout.rows.set("meanwhile", 300);
  await settled();
  expect(list.scrollTop).toBe(1564);

  conversation.shown.set(true);
  await resize();
  expect(list.scrollTop).toBe(conversation.end());

  // A reader who had scrolled up finds the same place.
  await conversation.wheelUp(500);
  const place = list.scrollTop;
  conversation.shown.set(false);
  conversation.lanes.set({
    ...conversation.lanes(),
    liveHead: [message("meanwhile"), message("more")],
  });
  await settled();
  conversation.shown.set(true);
  await resize();
  expect(list.scrollTop).toBe(place);
});

test("a narrow layout keeps the browser's scrollbar; a wide one draws its own over the list", async () => {
  open({ historyMounted: ids("row", 2) }, { compact: true });
  expect(list.dataset.overlayScrollbar).toBeUndefined();
  expect(list.style.scrollbarWidth).toBe("");
  open({ historyMounted: ids("row", 2) });
  expect(list.dataset.overlayScrollbar).toBe("true");
  expect(list.style.scrollbarWidth).toBe("none");
});

test("streaming aligns scrollHeight to 512px tile boundaries without exposing slack or leaving the end", async () => {
  const conversation = open({ historyMounted: ids("row", 20) }, { streaming: true });
  await resize();
  // Content is 2064px -> aligned up to 2560px (496px trailing slack), while scrollTop sits at 2064 - 500 = 1564.
  expect(list.scrollHeight % 512).toBe(0);
  expect(slackHeight()).toBeGreaterThan(0);
  expect(list.scrollTop).toBe(conversation.end());
  expect(conversation.nearEnd).toHaveBeenLastCalledWith(true);

  // Each observed growth follows once, even if the next frame has no new content.
  await frame();
  const scroll = vi.spyOn(list, "scrollTo");
  for (const height of [180, 250]) {
    layout.rows.set("row19", height);
    await resize();
    expect(list.scrollTop).toBe(conversation.end());
    await frame();
  }
  expect(scroll).toHaveBeenCalledTimes(2);

  // User wheel up immediately drops trailing slack and leaves the end.
  await conversation.wheelUp(200);
  expect(slackHeight()).toBe(0);
  expect(following()).toBe(false);
  expect(conversation.nearEnd).toHaveBeenLastCalledWith(false);
});
