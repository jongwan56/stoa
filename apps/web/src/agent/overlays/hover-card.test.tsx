// @vitest-environment jsdom
import { signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { mountView } from "../test-kit";
import { HoverCard, type HoverCardHandle } from "./hover-card";

afterEach(() => vi.useRealTimers());

const card = (name = "컨텍스트 윈도우") =>
  document.querySelector<HTMLElement>(`[aria-label="${name}"][data-slot="popover-content"]`);

function draw(name = "컨텍스트 윈도우", disabled = signal(false)) {
  let handle: HoverCardHandle | undefined;
  let trigger: HTMLElement | undefined;
  mountView(
    () => (
      <HoverCard
        disabled={disabled}
        label={name}
        role="dialog"
        handle={(card) => {
          handle = card;
        }}
        content={
          <div>
            <p>{name} 세부</p>
            <button type="button">자세히</button>
          </div>
        }
      >
        {(bind) => (
          <button
            type="button"
            ref={(element) => {
              trigger = element;
              bind(element);
            }}
          >
            {name}
          </button>
        )}
      </HoverCard>
    ),
    null,
  );
  return {
    handle: () => handle as HoverCardHandle,
    trigger: () => trigger as HTMLElement,
    disabled,
  };
}

/** Lets the frames focus moves in and a closing card fades out in pass. */
async function frames() {
  vi.useRealTimers();
  for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done));
}

test("a pointer opens the card at once, and it closes 100ms after the pointer leaves", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { trigger, handle } = draw();
  trigger().dispatchEvent(new PointerEvent("pointerenter"));
  expect(handle().open()).toBe(true);
  expect(card()?.textContent).toContain("세부");
  expect(card()?.getAttribute("role")).toBe("dialog");
  trigger().dispatchEvent(new PointerEvent("pointerleave"));
  vi.advanceTimersByTime(99);
  expect(handle().open()).toBe(true);
  // Coming back in time keeps it.
  trigger().dispatchEvent(new PointerEvent("pointerenter"));
  vi.advanceTimersByTime(50);
  expect(handle().open()).toBe(true);
  trigger().dispatchEvent(new PointerEvent("pointerleave"));
  vi.advanceTimersByTime(100);
  expect(handle().open()).toBe(false);
});

test("Enter on the trigger opens the card and moves focus to its first control", async () => {
  const { trigger, handle } = draw();
  trigger().focus();
  trigger().dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  expect(handle().open()).toBe(true);
  await frames();
  expect(document.activeElement?.textContent).toBe("자세히");
});

test("Escape closes the card and gives focus back to the trigger; other keys pass", async () => {
  const { trigger, handle } = draw();
  trigger().focus();
  trigger().dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  await frames();
  const tab = { key: "Tab", preventDefault: vi.fn() };
  expect(handle().escape(tab)).toBe(false);
  const closing = { key: "Escape", preventDefault: vi.fn() };
  expect(handle().escape(closing)).toBe(true);
  expect(closing.preventDefault).toHaveBeenCalled();
  expect(handle().open()).toBe(false);
  expect(document.activeElement).toBe(trigger());
  expect(handle().escape({ key: "Escape", preventDefault: () => {} })).toBe(false);
});

test("one card opens at a time, a disabled card closes, and the window changing size closes it", async () => {
  const first = draw("첫째");
  const second = draw("둘째");
  first.trigger().dispatchEvent(new PointerEvent("pointerenter"));
  second.trigger().dispatchEvent(new PointerEvent("pointerenter"));
  expect(first.handle().open()).toBe(false);
  expect(second.handle().open()).toBe(true);
  second.disabled.set(true);
  expect(second.handle().open()).toBe(false);
  second.disabled.set(false);
  second.trigger().dispatchEvent(new PointerEvent("pointerenter"));
  window.dispatchEvent(new Event("resize"));
  expect(second.handle().open()).toBe(false);
});

test("a pointer moving from the trigger onto the card keeps it open", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { trigger, handle } = draw();
  trigger().dispatchEvent(new PointerEvent("pointerenter"));
  const onto = card()?.parentElement as HTMLElement;
  trigger().dispatchEvent(new PointerEvent("pointerleave", { relatedTarget: onto }));
  vi.advanceTimersByTime(200);
  expect(handle().open()).toBe(true);
});
