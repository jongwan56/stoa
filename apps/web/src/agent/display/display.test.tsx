// @vitest-environment jsdom
import { screen } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Alert } from "@/ui/alert";
import { mountView } from "../test-kit";
import { HighlightedText } from "./highlighted-text";
import { LoadingSpinner } from "./loading-spinner";
import { Shortcut } from "./shortcut";
import { StatusBadge } from "./status-badge";
import { StatusIcon } from "./status-icon";
import { RUNNING_COLOR, StatusRing } from "./status-ring";
import { SyncedLoader } from "./synced-loader";
import { TreeChevron, treeRowInset } from "./tree-primitives";

let realMatchMedia: typeof window.matchMedia;
let reduced = false;

beforeEach(() => {
  realMatchMedia = window.matchMedia;
  reduced = false;
  window.matchMedia = ((query: string) => ({
    media: query,
    matches: query.includes("reduced-motion") && reduced,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.useRealTimers();
});

test("a spinner is an unnamed progress bar turning Stoa's loader at the size asked", () => {
  const { container } = mountView(
    () => [
      <LoadingSpinner color="#123456" />,
      <LoadingSpinner size="large" />,
      <LoadingSpinner size={14} color="currentColor" />,
    ],
    {},
  );
  const bars = screen.getAllByRole("progressbar");
  expect(bars).toHaveLength(3);
  expect(bars[0]?.getAttribute("aria-valuemin")).toBe("0");
  expect(bars[0]?.getAttribute("aria-valuemax")).toBe("1");
  expect(bars[0]?.hasAttribute("aria-label")).toBe(false);
  const loaders = [...container.querySelectorAll("svg.lucide-loader-circle")];
  expect(loaders.map((loader) => loader.getAttribute("width"))).toEqual(["20", "36", "14"]);
  expect(loaders.map((loader) => loader.getAttribute("stroke"))).toEqual([
    "#123456",
    "currentColor",
    "currentColor",
  ]);
  // It holds still for readers who asked for less motion.
  expect(loaders[0]?.getAttribute("class")).toContain("motion-reduce:animate-none");
});

test("an error says what went wrong as an alert", () => {
  mountView(() => <Alert>답을 보내지 못했습니다</Alert>, {});
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe("답을 보내지 못했습니다");
  expect(alert.parentElement?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
});

test("a badge is a pill with its words", () => {
  const { container } = mountView(() => <StatusBadge label="project" />, {});
  expect(container.querySelector(".rounded-full")?.textContent).toBe("project");
});

test("a suggestion marks the characters its query matched", () => {
  const { container } = mountView(
    () => [
      <HighlightedText
        text="review-pr"
        ranges={[
          { start: 0, length: 3 },
          { start: 7, length: 2 },
        ]}
      />,
      <HighlightedText text="commit" />,
    ],
    {},
  );
  const [marked, plain] = [...container.querySelectorAll(":scope > span")];
  expect([...(marked?.querySelectorAll("mark") ?? [])].map((mark) => mark.textContent)).toEqual([
    "rev",
    "pr",
  ]);
  expect(marked?.textContent).toBe("review-pr");
  expect(plain?.textContent).toBe("commit");
  expect(plain?.querySelector("mark")).toBeNull();
});

test("a shortcut's keys show once a hardware keyboard has shown itself", () => {
  const { container } = mountView(
    () => [
      <Shortcut chord={[["Esc"]]} />,
      <Shortcut chord={[["mod", "k"], ["n"]]} />,
      <Shortcut keys={[]} />,
    ],
    {},
  );
  expect(container.querySelectorAll("kbd")).toHaveLength(0);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
  const keys = [...container.querySelectorAll("kbd")];
  expect(keys.map((key) => key.textContent)).toContain("Esc");
  expect(keys.at(-1)?.textContent).toBe("N");
  expect(keys).toHaveLength(3);
  expect(keys[0]?.getAttribute("data-slot")).toBe("kbd");
  // A chord of steps is set in a row; a shortcut without keys leaves nothing.
  expect(container.querySelectorAll("span.inline-flex > kbd")).toHaveLength(2);
});

test("an Agent's state marks its icon's corner", () => {
  const { container, props } = mountView(
    (state) => () => (
      <StatusIcon state={state().state} backdrop="field" size={16}>
        <svg data-testid="agent-mark" />
      </StatusIcon>
    ),
    { state: "running" as "running" | "failed" | "attention" | "needs_input" | null },
  );
  expect(screen.getByRole("progressbar").getAttribute("aria-label")).toBeTruthy();
  expect(screen.getByTestId("agent-mark")).toBeTruthy();

  props.set({ state: "failed" });
  // The dot sits on a 1px edge of the field it is cut out of.
  const dot = container.querySelector<HTMLElement>(".p-px");
  expect(dot?.style.backgroundImage).toContain("--field");
  expect(dot?.querySelector<HTMLElement>(".size-full")?.style.backgroundColor).toBe(
    "var(--danger)",
  );
  expect(screen.queryByRole("progressbar")).toBeNull();

  props.set({ state: "attention" });
  expect(container.querySelector<HTMLElement>(".p-px .size-full")?.style.backgroundColor).toBe(
    "var(--success)",
  );

  props.set({ state: "needs_input" });
  const alert = container.querySelector("svg.lucide-circle-alert");
  expect(alert?.getAttribute("fill")).toBe("var(--warning)");
  expect(container.querySelector(".p-px")).toBeNull();

  props.set({ state: null });
  expect(container.querySelectorAll("[style*='right']")).toHaveLength(0);
});

test("a ring turns on the document's clock, so every ring is in step", () => {
  const started: number[] = [];
  const cancel = vi.fn();
  const animate = vi.fn(() => {
    const spin = { startTime: null as number | null, cancel };
    queueMicrotask(() => started.push(spin.startTime ?? -1));
    return spin;
  });
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
  try {
    const { unmount } = mountView(() => <StatusRing />, {});
    expect(animate).toHaveBeenCalledTimes(1);
    unmount();
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  }
  return Promise.resolve().then(() => expect(started).toEqual([0]));
});

test("a ring is drawn in the running color", () => {
  const { container } = mountView(() => <StatusRing backdrop="selected" />, {});
  const frame = container.firstElementChild as HTMLElement;
  expect(frame.style.backgroundImage).toContain("--interactive-selected");
  expect(container.innerHTML).toContain(RUNNING_COLOR);
});

test("loaders light the same dots from the wall clock and stop while hidden", () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const first = mountView(() => <SyncedLoader size={14} />, {});
  vi.advanceTimersByTime(500);
  const second = mountView(() => <SyncedLoader size={14} />, {});
  const lit = (container: HTMLElement) =>
    [...container.querySelectorAll("svg > circle")].map((dot) => dot.getAttribute("fill-opacity"));
  expect(lit(second.container)).toEqual(lit(first.container));
  expect(lit(first.container)).toHaveLength(6);

  first.active.set(false);
  const held = lit(first.container);
  vi.advanceTimersByTime(300);
  expect(lit(first.container)).toEqual(held);
  expect(lit(second.container)).not.toEqual(held);
});

test("a loader holds its first pattern for readers who asked for less motion", () => {
  reduced = true;
  vi.useFakeTimers();
  vi.setSystemTime(500);
  const { container } = mountView(() => <SyncedLoader />, {});
  const lit = () =>
    [...container.querySelectorAll("svg > circle")].map((dot) => dot.getAttribute("fill-opacity"));
  const first = lit();
  vi.advanceTimersByTime(400);
  expect(lit()).toEqual(first);
  expect(first[0]).toBe("1");
});

test("a folder's chevron turns down while open, and rows indent by depth", () => {
  const { container, props } = mountView((state) => () => <TreeChevron expanded={state().open} />, {
    open: false,
  });
  expect(container.querySelector("svg")?.getAttribute("data-expanded")).toBe("false");
  props.set({ open: true });
  expect(container.querySelector("svg")?.getAttribute("data-expanded")).toBe("true");
  expect(treeRowInset(2) - treeRowInset(0)).toBe(24);
});
