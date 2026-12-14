// @vitest-environment jsdom
import { type Signal, signal } from "@stoa/view";
import { beforeEach, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";

vi.mock("@stoa/agent-core/constants/layout", async () => {
  const { signal } = await import("@stoa/view");
  const compact = signal(false);
  return { compact, isNarrowWindow: () => compact() };
});

const layout = (await import("@stoa/agent-core/constants/layout")) as unknown as {
  compact: Signal<boolean>;
};
const { Tooltip } = await import("./tooltip");

beforeEach(() => layout.compact.set(false));

const tooltip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
const button = () => document.querySelector<HTMLButtonElement>("[data-trigger]") as HTMLElement;

function pointer(type: "pointerenter" | "pointerleave", pointerType = "mouse") {
  button().dispatchEvent(new PointerEvent(type, { pointerType }));
}

/** Lets the frames a closing tooltip fades out in pass. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done));
  await settle();
}

function draw(
  options: {
    delay?: number;
    disabled?: Signal<boolean>;
    enabledOnMobile?: boolean;
    onHoverIn?: () => void;
    content?: () => string;
  } = {},
) {
  return mountView(
    () => (
      <Tooltip
        content={options.content ?? "첨부 추가"}
        delay={options.delay}
        disabled={options.disabled}
        enabledOnMobile={options.enabledOnMobile}
        onHoverIn={options.onHoverIn}
        offset={8}
      >
        {(trigger) => (
          <button type="button" data-trigger="" ref={trigger.ref}>
            첨부
          </button>
        )}
      </Tooltip>
    ),
    null,
  );
}

test("a pointer on the trigger opens the tooltip, named by its role, and leaving closes it", async () => {
  draw();
  expect(tooltip()).toBeNull();
  pointer("pointerenter");
  expect(tooltip()?.textContent).toBe("첨부 추가");
  expect(tooltip()?.dataset.slot).toBe("tooltip-content");
  expect(tooltip()?.className).toContain("bg-tooltip");
  pointer("pointerleave");
  await frames();
  expect(tooltip()).toBeNull();
});

test("the trigger's delay passes before a pointer opens it, counted from when it came", async () => {
  vi.useFakeTimers();
  try {
    draw({ delay: 250 });
    pointer("pointerenter");
    vi.advanceTimersByTime(200);
    // Moving on and off the trigger again does not start the count anew.
    pointer("pointerenter");
    vi.advanceTimersByTime(40);
    expect(tooltip()).toBeNull();
    vi.advanceTimersByTime(10);
    expect(tooltip()?.textContent).toBe("첨부 추가");
  } finally {
    vi.useRealTimers();
  }
});

test("keyboard focus opens it at once, focus a pointer left does not, and leaving focus closes it", async () => {
  draw({ delay: 300 });
  document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
  button().focus();
  expect(tooltip()).toBeNull();
  button().blur();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  button().focus();
  expect(tooltip()?.textContent).toBe("첨부 추가");
  button().blur();
  await frames();
  expect(tooltip()).toBeNull();
});

test("pressing the trigger closes it, and a finger's tap never opens it", async () => {
  const hovered = vi.fn();
  draw({ onHoverIn: hovered });
  pointer("pointerenter");
  expect(hovered).toHaveBeenCalledOnce();
  button().click();
  await frames();
  expect(tooltip()).toBeNull();
  pointer("pointerenter", "touch");
  button().click();
  await frames();
  expect(tooltip()).toBeNull();
});

test("a disabled trigger and phone-sized screens open none, unless the trigger asks on phones", async () => {
  const disabled = signal(true);
  draw({ disabled });
  pointer("pointerenter");
  expect(tooltip()).toBeNull();
  document.body.replaceChildren();
  layout.compact.set(true);
  draw();
  pointer("pointerenter");
  expect(tooltip()).toBeNull();
  document.body.replaceChildren();
  draw({ enabledOnMobile: true });
  // On a phone a press opens it.
  button().click();
  expect(tooltip()?.textContent).toBe("첨부 추가");
});

test("a hidden Pane shows none, and one with nothing to say opens none", async () => {
  const view = draw();
  pointer("pointerenter");
  expect(tooltip()).not.toBeNull();
  view.active.set(false);
  await frames();
  expect(tooltip()).toBeNull();
  view.active.set(true);
  expect(tooltip()).toBeNull();
  document.body.replaceChildren();
  draw({ content: () => "" });
  pointer("pointerenter");
  expect(tooltip()).toBeNull();
});

test("Escape leaves the tooltip open and goes on to the Pane", async () => {
  const keys = vi.fn();
  window.addEventListener("keydown", keys);
  try {
    draw();
    pointer("pointerenter");
    const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    button().dispatchEvent(key);
    expect(keys).toHaveBeenCalled();
    expect(key.defaultPrevented).toBe(false);
    expect(tooltip()?.textContent).toBe("첨부 추가");
  } finally {
    window.removeEventListener("keydown", keys);
  }
});
