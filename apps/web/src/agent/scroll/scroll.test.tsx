// @vitest-environment jsdom
import { OVERLAY_SCROLLBAR_HIDE_DELAY_MS } from "@stoa/agent-core/components/ui/overlay-scrollbar/visibility";
import { screen } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mountView } from "../test-kit";
import { attachHiddenEdges } from "./horizontal-scroll-boundary";
import { OverlayScrollbar } from "./overlay-scrollbar";

let lessMotion = false;
const resized = new Set<() => void>();

class Sizes {
  constructor(private readonly callback: () => void) {}
  observe() {
    resized.add(this.callback);
  }
  disconnect() {
    resized.delete(this.callback);
  }
}

let realMatchMedia: typeof window.matchMedia;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", Sizes);
  lessMotion = false;
  realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    media: query,
    matches: query.includes("reduced-motion") && lessMotion,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  resized.clear();
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface Metrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** A list of the given metrics with the scrollbar over it. */
function list(start: Metrics, onUserScrollUp = () => {}) {
  const metrics = { ...start };
  const box = document.createElement("div");
  box.append(document.createElement("div"));
  for (const key of ["scrollTop", "clientHeight", "scrollHeight"] as const)
    Object.defineProperty(box, key, {
      get: () => metrics[key],
      set: (value: number) => {
        metrics[key] = value;
      },
    });
  document.body.append(box);
  mountView(() => <OverlayScrollbar scroller={() => box} onUserScrollUp={onUserScrollUp} />, {});
  return {
    metrics,
    scroll(change: Partial<Metrics>) {
      Object.assign(metrics, change);
      box.dispatchEvent(new Event("scroll"));
    },
    resize(change: Partial<Metrics>) {
      Object.assign(metrics, change);
      for (const callback of resized) callback();
    },
  };
}

const thumb = () => screen.getByTestId("workspace-overlay-scrollbar-thumb");
const grip = () => screen.getByTestId("workspace-overlay-scrollbar-grab");

function pointer(
  type: string,
  init: MouseEventInit & { pointerType?: string; pointerId?: number },
) {
  const event = new MouseEvent(type, { bubbles: true, ...init });
  Object.assign(event, {
    pointerType: init.pointerType ?? "mouse",
    pointerId: init.pointerId ?? 1,
  });
  return event;
}

test("a list that fits draws no scrollbar, and one appears when it outgrows its box", () => {
  const view = list({ scrollTop: 0, clientHeight: 500, scrollHeight: 400 });
  expect(screen.queryByTestId("workspace-overlay-scrollbar")).toBeNull();
  view.resize({ scrollHeight: 2000 });
  expect(thumb().style.opacity).toBe("0");
  expect(grip().tabIndex).toBe(-1);
});

test("the thumb stays away while a list opens at its end or follows new output", () => {
  const view = list({ scrollTop: 0, clientHeight: 500, scrollHeight: 2000 });
  view.scroll({ scrollTop: 1500 });
  view.scroll({ scrollHeight: 2100, scrollTop: 1600 });
  view.resize({ scrollHeight: 2180 });
  view.scroll({ scrollTop: 1680 });
  view.resize({ clientHeight: 460 });
  view.scroll({ scrollTop: 1720 });
  expect(thumb().style.opacity).toBe("0");
});

test("the reader scrolling shows the thumb at rest strength until a second has passed", () => {
  const view = list({ scrollTop: 0, clientHeight: 500, scrollHeight: 2000 });
  view.scroll({ scrollTop: 1500 });
  view.scroll({ scrollTop: 1400 });
  expect(thumb().style.opacity).toBe("0.4");
  expect(thumb().style.transitionDuration).toBe("80ms");
  // The thumb sits where the list is.
  expect(grip().style.transform).toBe(`translateY(${(1400 / 1500) * (500 - 125)}px)`);
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS - 1);
  view.scroll({ scrollTop: 1300 });
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS - 1);
  expect(thumb().style.opacity).toBe("0.4");
  vi.advanceTimersByTime(1);
  expect(thumb().style.opacity).toBe("0");
  expect(thumb().style.transitionDuration).toBe("200ms");
});

test("a pointer on the thumb shows it fully until it leaves; a finger does not", () => {
  list({ scrollTop: 1500, clientHeight: 500, scrollHeight: 2000 });
  grip().dispatchEvent(pointer("pointerenter", { pointerType: "touch" }));
  expect(thumb().style.opacity).toBe("0");
  grip().dispatchEvent(pointer("pointerenter", {}));
  expect(thumb().style.opacity).toBe("1");
  expect(thumb().dataset.emphasized).toBe("true");
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS * 3);
  expect(thumb().style.opacity).toBe("1");
  grip().dispatchEvent(pointer("pointerleave", {}));
  expect(thumb().style.opacity).toBe("0.4");
  expect(thumb().dataset.emphasized).toBeUndefined();
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS);
  expect(thumb().style.opacity).toBe("0");
});

test("dragging the thumb scrolls the list, telling once that the reader went up", () => {
  const up = vi.fn();
  const view = list({ scrollTop: 1500, clientHeight: 500, scrollHeight: 2000 }, up);
  grip().dispatchEvent(pointer("pointerdown", { clientY: 400, button: 0 }));
  expect(thumb().style.opacity).toBe("1");
  expect(grip().style.cursor).toBe("grabbing");
  window.dispatchEvent(pointer("pointermove", { clientY: 300 }));
  window.dispatchEvent(pointer("pointermove", { clientY: 200 }));
  expect(view.metrics.scrollTop).toBeLessThan(1500);
  expect(up).toHaveBeenCalledTimes(1);
  // Another pointer's moves are not this drag's.
  const at = view.metrics.scrollTop;
  window.dispatchEvent(pointer("pointermove", { clientY: 0, pointerId: 2 }));
  expect(view.metrics.scrollTop).toBe(at);
  window.dispatchEvent(pointer("pointerup", {}));
  expect(thumb().style.opacity).toBe("0.4");
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS);
  expect(thumb().style.opacity).toBe("0");
});

test("readers who asked for less motion see the thumb come and go without fading", () => {
  lessMotion = true;
  const view = list({ scrollTop: 0, clientHeight: 500, scrollHeight: 2000 });
  view.scroll({ scrollTop: 1500 });
  view.scroll({ scrollTop: 1380 });
  expect(thumb().style.opacity).toBe("0.4");
  expect(thumb().style.transitionDuration).toBe("0ms");
  vi.advanceTimersByTime(OVERLAY_SCROLLBAR_HIDE_DELAY_MS);
  expect(thumb().style.opacity).toBe("0");
});

test("hidden edge attributes mark the sides of a row that hide content", () => {
  const metrics = { scrollLeft: 0, scrollWidth: 600, clientWidth: 300 };
  const row = document.createElement("div");
  for (const key of ["scrollLeft", "scrollWidth", "clientWidth"] as const)
    Object.defineProperty(row, key, { get: () => metrics[key] });
  document.body.append(row);
  let edges!: ReturnType<typeof attachHiddenEdges>;
  const view = mountView(() => {
    edges = attachHiddenEdges(row);
    return null;
  }, {});
  const shown = () => [row.hasAttribute("data-scroll-left"), row.hasAttribute("data-scroll-right")];
  expect(shown()).toEqual([false, true]);
  expect(edges()).toEqual({ left: false, right: true });
  metrics.scrollLeft = 150;
  row.dispatchEvent(new Event("scroll"));
  expect(shown()).toEqual([true, true]);
  expect(edges()).toEqual({ left: true, right: true });
  metrics.scrollLeft = 300;
  row.dispatchEvent(new Event("scroll"));
  expect(shown()).toEqual([true, false]);
  expect(edges()).toEqual({ left: true, right: false });
  metrics.scrollWidth = 300;
  metrics.scrollLeft = 0;
  for (const callback of resized) callback();
  expect(shown()).toEqual([false, false]);
  expect(edges()).toEqual({ left: false, right: false });
  view.unmount();
  expect(shown()).toEqual([false, false]);
});
