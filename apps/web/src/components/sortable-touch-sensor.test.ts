// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { SORTABLE_TOUCH_DELAY, SortableTouchSensor } from "./sortable-touch-sensor";

function touch(type: string, x: number, y: number, cancelable = true) {
  return new TouchEvent(type, {
    bubbles: true,
    cancelable,
    touches: type === "touchend" ? [] : [{ identifier: 1, clientX: x, clientY: y } as Touch],
  });
}

function setup() {
  vi.useFakeTimers();
  const target = document.body.appendChild(document.createElement("button"));
  const event = touch("touchstart", 100, 100);
  target.dispatchEvent(event);
  const callbacks = {
    onStart: vi.fn(),
    onMove: vi.fn(),
    onEnd: vi.fn(),
    onCancel: vi.fn(),
    onAbort: vi.fn(),
  };
  new SortableTouchSensor({ event, active: "first", ...callbacks });
  return { target, ...callbacks };
}

afterEach(() => {
  window.dispatchEvent(new Event("blur"));
  vi.runAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
});

test.each([
  [70, 101],
  [101, 130],
])("early movement (%i, %i) belongs to drawer or scrolling", (x, y) => {
  const s = setup();
  const drawer = vi.fn((event: Event) => event.stopPropagation());
  document.addEventListener("touchmove", drawer, { capture: true, once: true });
  s.target.dispatchEvent(touch("touchmove", x, y));
  vi.advanceTimersByTime(SORTABLE_TOUCH_DELAY + 100);
  expect(drawer).toHaveBeenCalledOnce();
  expect(s.onAbort).toHaveBeenCalledWith("first");
  expect(s.onStart).not.toHaveBeenCalled();
  expect(s.onMove).not.toHaveBeenCalled();
});

test("a tap does not start sorting or suppress selection", () => {
  const s = setup();
  s.target.dispatchEvent(touch("touchend", 100, 100));
  vi.advanceTimersByTime(SORTABLE_TOUCH_DELAY);
  expect(s.onStart).not.toHaveBeenCalled();
  expect(s.target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(
    true,
  );
});

test("long press owns moves before drawer capture and suppresses the release click", () => {
  const s = setup();
  const drawer = vi.fn();
  document.addEventListener("touchmove", drawer, true);
  try {
    s.target.dispatchEvent(touch("touchmove", 103, 101));
    vi.advanceTimersByTime(SORTABLE_TOUCH_DELAY);
    expect(s.onStart).toHaveBeenCalledWith({ x: 100, y: 100 });
    drawer.mockClear();
    const move = touch("touchmove", 103, 200);
    s.target.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    expect(drawer).not.toHaveBeenCalled();
    expect(s.onMove).toHaveBeenCalledWith({ x: 103, y: 200 });
    s.target.dispatchEvent(touch("touchend", 103, 200));
    expect(s.onEnd).toHaveBeenCalledOnce();
    expect(
      s.target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
    ).toBe(false);
    vi.advanceTimersByTime(60);
    expect(
      s.target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
    ).toBe(true);
  } finally {
    document.removeEventListener("touchmove", drawer, true);
  }
});

test.each(["touchcancel", "blur", "resize", "touchstart"])(
  "%s cancels sorting without committing",
  (type) => {
    const s = setup();
    vi.advanceTimersByTime(SORTABLE_TOUCH_DELAY);
    s.target.dispatchEvent(new Event(type, { bubbles: true }));
    s.target.dispatchEvent(touch("touchend", 100, 100));
    expect(s.onCancel).toHaveBeenCalledOnce();
    expect(s.onEnd).not.toHaveBeenCalled();
  },
);

test("a gesture already claimed by native scrolling cannot reorder", () => {
  const s = setup();
  vi.advanceTimersByTime(SORTABLE_TOUCH_DELAY);
  s.target.dispatchEvent(touch("touchmove", 100, 150, false));
  expect(s.onCancel).toHaveBeenCalledOnce();
  expect(s.onMove).not.toHaveBeenCalled();
});
