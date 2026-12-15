// @vitest-environment jsdom
import { For, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentBackgroundTask, AgentTurnState } from "../generated/v3-server-message.schema";
import { AgentStatusIndicator } from "./agent-status-indicator";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test element");
  return value;
}

let container: HTMLDivElement;
let unmount: (() => void) | undefined;

const animate = vi.fn(() => ({ startTime: null as number | null, cancel: vi.fn(), play: vi.fn() }));

beforeEach(() => {
  animate.mockClear();
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  container.remove();
  document.body.innerHTML = "";
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Points at `element` the way a mouse does and returns the app tooltip it opens, if any. */
async function hoverHint(element: Element) {
  element.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" }));
  await new Promise((resolve) => setTimeout(resolve, 600));
  const text = document.querySelector('[data-slot="tooltip-content"]')?.textContent ?? null;
  element.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
  return text;
}

test.each([false, true])(
  "aligns the running ring to the document timeline (sidebar: %s)",
  (sidebar) => {
    const state = signal<AgentTurnState>("running");
    unmount = mount(<AgentStatusIndicator state={state} sidebar={sidebar} />, container);
    const svg = required(container.querySelector(".agent-status-running"));
    expect(svg.querySelector("animateTransform")).toBeNull();
    const target = sidebar ? required(svg.parentElement) : svg;
    if (sidebar) {
      expect(target).toBeInstanceOf(HTMLSpanElement);
      expect(target.children).toHaveLength(1);
    }
    expect(animate.mock.contexts).toEqual([target]);
    expect(animate).toHaveBeenCalledWith(
      { transform: ["rotate(0deg)", "rotate(360deg)"] },
      { duration: 1000, easing: "linear", iterations: Infinity },
    );
    const animation = animate.mock.results[0]?.value;
    expect(animation.startTime).toBe(0);
    state.set("completed");
    expect(animation.cancel).toHaveBeenCalledOnce();
  },
);

test("moving a running sidebar row reattaches only its animation to the shared clock", () => {
  const order = signal(["a", "b", "c"]);
  const state = signal<AgentTurnState>("running");
  unmount = mount(
    <For each={order}>
      {(id) => (
        <div data-row={id}>
          <AgentStatusIndicator sidebar state={state} />
        </div>
      )}
    </For>,
    container,
  );
  const target = required(
    container.querySelector('[data-row="c"] .agent-status-running')?.parentElement,
  );
  const spin = animate.mock.results[animate.mock.contexts.indexOf(target)]?.value;
  spin.startTime = 123;
  order.set(["c", "a", "b"]);
  expect(container.firstElementChild?.contains(target)).toBe(true);
  expect(animate).toHaveBeenCalledTimes(3);
  expect(spin.cancel).toHaveBeenCalledOnce();
  expect(spin.play).toHaveBeenCalledOnce();
  expect(spin.startTime).toBe(0);
  for (const result of animate.mock.results) {
    if (result.value !== spin) expect(result.value.cancel).not.toHaveBeenCalled();
  }
  state.set("completed");
  order.set(["a", "b", "c"]);
  expect(spin.play).toHaveBeenCalledOnce();
});

test("changing reduced motion stops and restores the ring without losing the unread dot or label", () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  unmount = mount(
    <AgentStatusIndicator
      state="completed"
      backgroundTasks={[{ id: "b1", kind: "local_bash", description: "Run the tests" }]}
      live
    />,
    container,
  );
  const status = required(container.querySelector('[role="status"]'));
  const label = status.textContent;
  expect(animate).toHaveBeenCalledOnce();
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  expect(animate.mock.results[0]?.value.cancel).toHaveBeenCalledOnce();
  expect(animate).toHaveBeenCalledOnce();
  expect(status.querySelector(".agent-status-dot")).not.toBeNull();
  expect(status.textContent).toBe(label);
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  expect(animate).toHaveBeenCalledTimes(2);
  expect(animate.mock.results[1]?.value.startTime).toBe(0);
});

test("keeps status text accessible when the visible label is omitted", () => {
  unmount = mount(<AgentStatusIndicator state="completed" live />, container);
  const status = container.querySelector<HTMLElement>('[role="status"]');
  expect(status?.className).toContain("icon-only");
  expect(status?.querySelector(".sr-only")?.textContent).toBe("에이전트 완료 · 읽지 않음");
});

test("connection recovery has its own label and icon", () => {
  unmount = mount(<AgentStatusIndicator state="recovering" live />, container);
  const status = required(container.querySelector<HTMLElement>('[role="status"]'));
  expect(status.textContent).toBe("에이전트 연결 복구 중");
  expect(status.querySelector(".agent-status-recovering")).not.toBeNull();
  expect(animate).not.toHaveBeenCalled();
});

test("an unread completion is a primary ring-dot, a read one is a hollow muted ring, and handled draws nothing", async () => {
  const isRead = signal(false);
  const handled = signal(false);
  const tasks = signal<readonly AgentBackgroundTask[] | undefined>(undefined);
  unmount = mount(
    <AgentStatusIndicator
      state="completed"
      read={isRead}
      handled={handled}
      backgroundTasks={tasks}
    />,
    container,
  );
  const unread = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(unread.querySelector(".agent-status-unread")).not.toBeNull();
  expect(unread.className).toContain("text-primary");
  expect(unread.className).toContain("unread");
  expect(await hoverHint(unread)).toBe("완료 · 읽지 않음");

  isRead.set(true);
  const waiting = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(waiting.querySelector(".agent-status-read")).not.toBeNull();
  expect(waiting.querySelector(".agent-status-unread")).toBeNull();
  expect(waiting.className).toContain("text-muted-foreground");
  expect(waiting.className).not.toContain("text-primary");
  expect(waiting.className).toContain("[&_svg]:stroke-[2]");
  // The meaning sits in the app tooltip, never the browser's title bubble.
  expect(waiting.hasAttribute("title")).toBe(false);
  expect(await hoverHint(waiting)).toBe("완료 · 처리 대기");

  handled.set(true);
  expect(container.querySelector(".agent-runtime-status")).toBeNull();
  // Work the agent will wake for still shows its wait.
  tasks.set([{ id: "b1", kind: "local_bash", description: "Run the tests" }]);
  expect(container.querySelector(".agent-runtime-status .agent-status-background")).not.toBeNull();
});

test("failed and interrupted outcomes soften to muted once read while keeping vivid color in turn footers", async () => {
  const isRead = signal(false);
  unmount = mount(<AgentStatusIndicator state="failed" read={isRead} />, container);
  const unread = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(unread.className).toContain("text-destructive");
  expect(await hoverHint(unread)).toBe("실패 · 읽지 않음");

  isRead.set(true);
  const seen = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(seen.className).toContain("text-muted-foreground");
  expect(seen.className).not.toContain("text-destructive");
  expect(await hoverHint(seen)).toBe("실패 · 처리 대기");
});

test("a read outcome with background work shows the slow-spinning dashed ring and an unread one adds the center dot", async () => {
  const backgroundTasks = [{ id: "b1", kind: "local_bash", description: "Run the tests" }];
  const isRead = signal(true);
  const state = signal<AgentTurnState>("completed");
  unmount = mount(
    <AgentStatusIndicator state={state} read={isRead} backgroundTasks={backgroundTasks} />,
    container,
  );
  const status = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(status.className).toContain("background");
  expect(status.className).not.toContain("subagent");
  expect(status.className).not.toContain("completed");
  expect(status.className).not.toContain("text-primary");
  expect(status.className).toContain("[&_svg]:stroke-[2]");
  expect(status.querySelector(".agent-status-background")).not.toBeNull();
  expect(status.querySelector(".agent-status-background-unread")).toBeNull();
  expect(animate).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ duration: 6000 }),
  );
  expect(await hoverHint(status)).toBe("백그라운드 작업 중 · Run the tests");

  // An unread answer adds the same primary center dot inside the dashed ring until it is read.
  isRead.set(false);
  const unread = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(unread.className).toContain("background");
  expect(unread.className).not.toContain("completed");
  expect(unread.className).toContain("text-primary");
  expect(unread.querySelector(".agent-status-read")).toBeNull();
  expect(unread.querySelector(".agent-status-unread")).toBeNull();
  expect(unread.querySelector(".agent-status-background-unread")).not.toBeNull();
  // Only the outer dashed ring spins; the center dot stays stationary.
  const ring = required(unread.querySelector(".agent-status-icon"));
  const dot = required(unread.querySelector(".agent-status-dot"));
  expect(dot.parentElement).toBe(ring.parentElement);
  expect(animate.mock.contexts.at(-1)).toBe(ring);
  expect(animate).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ duration: 6000 }),
  );
  expect(await hoverHint(unread)).toBe("백그라운드 작업 중 · 읽지 않음 · Run the tests");
});

test("running subagents spin a primary dashed 270° arc at running cadence, keeping the center dot for unread answers", async () => {
  const subagentTasks: readonly AgentBackgroundTask[] = [
    { id: "b1", kind: "local_bash", description: "Run the tests" },
    { id: "a1", kind: "local_agent", description: "Review the diff" },
  ];
  const isRead = signal(true);
  unmount = mount(
    <AgentStatusIndicator state="completed" read={isRead} backgroundTasks={subagentTasks} />,
    container,
  );
  const readSubagent = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(readSubagent.className).toContain("subagent");
  expect(readSubagent.className).toContain("text-primary");
  expect(readSubagent.querySelector(".agent-status-subagent")).not.toBeNull();
  expect(readSubagent.querySelector(".agent-status-subagent-unread")).toBeNull();
  expect(animate).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ duration: 1000 }),
  );

  isRead.set(false);
  const unreadSubagent = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
  expect(unreadSubagent.className).toContain("subagent");
  expect(unreadSubagent.className).toContain("unread");
  expect(unreadSubagent.className).toContain("text-primary");
  expect(unreadSubagent.querySelector(".agent-status-subagent-unread")).not.toBeNull();
  const ring = required(unreadSubagent.querySelector(".agent-status-icon"));
  const dot = required(unreadSubagent.querySelector(".agent-status-dot"));
  expect(dot.parentElement).toBe(ring.parentElement);
  expect(animate.mock.contexts.at(-1)).toBe(ring);
  expect(animate).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ duration: 1000 }),
  );
  expect(await hoverHint(unreadSubagent)).toBe(
    "백그라운드 작업 중 · 읽지 않음 · Run the tests 외 1개",
  );
});

test("every visible agent status icon shares stroke-width 2 without per-state overrides", () => {
  const backgroundTasks: readonly AgentBackgroundTask[] = [
    { id: "b1", kind: "local_bash", description: "Run the tests" },
  ];
  const subagentTasks: readonly AgentBackgroundTask[] = [
    { id: "a1", kind: "local_agent", description: "Review the diff" },
  ];
  const cases = [
    { state: "running" as const },
    { state: "running" as const, pendingQuestion: true },
    { state: "recovering" as const },
    { state: "completed" as const, read: false },
    { state: "completed" as const, read: true },
    { state: "completed" as const, read: false, backgroundTasks },
    { state: "completed" as const, read: true, backgroundTasks },
    { state: "completed" as const, read: false, backgroundTasks: subagentTasks },
    { state: "completed" as const, read: true, backgroundTasks: subagentTasks },
    { state: "failed" as const, read: false },
    { state: "failed" as const, read: true },
    { state: "interrupted" as const, read: false },
    { state: "interrupted" as const, read: true },
  ];
  for (const props of cases) {
    unmount = mount(<AgentStatusIndicator {...props} />, container);
    const status = required(container.querySelector<HTMLElement>(".agent-runtime-status"));
    const svg = required(status.querySelector<SVGSVGElement>("svg"));
    expect(status.className.match(/\[&_svg\]:stroke-\[[^\]]+\]/g)).toEqual(["[&_svg]:stroke-[2]"]);
    expect(svg.style.getPropertyValue("stroke-width")).toBe("");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    unmount();
    unmount = undefined;
  }
});
