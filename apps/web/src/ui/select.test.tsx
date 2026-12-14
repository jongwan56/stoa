// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerNativeBack } from "../native-back";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { SurfaceActivity } from "./surface";

const THEMES = [
  { value: "system", label: "시스템" },
  { value: "light", label: "라이트" },
  { value: "dark", label: "다크" },
];
/** Waits for the animation frames a popup uses to move focus, then for promises they started. */
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
  return container;
}

const trigger = () => document.querySelector('[data-slot="select-trigger"]') as HTMLButtonElement;
const opened = () => document.querySelector('[data-slot="select-content"][data-open]');
const option = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (element) => element.textContent === name,
  );

function key(name: string, target: Element | null = document.activeElement) {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target?.dispatchEvent(event);
  return event;
}

function Themes(props: { onValueChange?: (value: string) => void; initial?: string | null }) {
  const value = signal<string | null>(props.initial === undefined ? "light" : props.initial);
  return (
    <Select
      name="theme"
      value={value}
      items={THEMES}
      onValueChange={(next: string) => {
        value.set(next);
        props.onValueChange?.(next);
      }}
    >
      <SelectTrigger id="theme" class="w-44">
        <SelectValue placeholder="고르기" />
      </SelectTrigger>
      <SelectContent>
        {THEMES.map((theme) => (
          <SelectItem value={theme.value}>{theme.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

test("the trigger shows the chosen value's label, or the placeholder", () => {
  show(() => [<Themes />, <Themes initial={null} />]);
  const [chosen, empty] = document.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]');
  expect(chosen?.textContent).toBe("라이트");
  expect(chosen?.hasAttribute("data-placeholder")).toBe(false);
  expect(empty?.textContent).toBe("고르기");
  expect(empty?.hasAttribute("data-placeholder")).toBe(true);
  expect(chosen?.getAttribute("role")).toBe("combobox");
  expect(chosen?.getAttribute("aria-haspopup")).toBe("listbox");
  expect((document.querySelector('input[name="theme"]') as HTMLInputElement).value).toBe("light");
});

test("opens on the focused chosen item, moves with the keys and picks with Enter", async () => {
  const change = vi.fn();
  show(() => <Themes onValueChange={change} />);
  trigger().focus();
  key("ArrowDown", trigger());
  await frames();
  expect(opened()).not.toBeNull();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(option("라이트"));
  expect(option("라이트")?.getAttribute("aria-selected")).toBe("true");
  expect(option("라이트")?.querySelector("svg")).not.toBeNull();
  key("ArrowDown");
  expect(document.activeElement).toBe(option("다크"));
  expect(option("다크")?.hasAttribute("data-highlighted")).toBe(true);
  key("ArrowDown");
  expect(document.activeElement).toBe(option("다크"));
  key("Home");
  expect(document.activeElement).toBe(option("시스템"));
  key("End");
  key("Enter");
  expect(change).toHaveBeenCalledWith("dark");
  await frames();
  expect(opened()).toBeNull();
  expect(trigger().textContent).toBe("다크");
  expect(document.activeElement).toBe(trigger());
});

test("typing jumps to the item that starts with the typed text", async () => {
  show(() => <Themes />);
  trigger().click();
  await frames();
  key("시");
  expect(document.activeElement).toBe(option("시스템"));
  key("다");
  await new Promise((resolve) => setTimeout(resolve, 600));
  key("다");
  expect(document.activeElement).toBe(option("다크"));
});

test("a press picks an item and Escape closes without a choice", async () => {
  const change = vi.fn();
  show(() => <Themes onValueChange={change} />);
  trigger().click();
  await frames();
  (option("시스템") as HTMLElement).click();
  expect(change).toHaveBeenCalledWith("system");
  await frames();
  expect(opened()).toBeNull();
  trigger().click();
  await frames();
  key("Escape");
  await frames();
  expect(opened()).toBeNull();
  expect(change).toHaveBeenCalledTimes(1);
});

test("Back closes an open list before anything below it", async () => {
  const navigate = vi.fn();
  const remove = registerNativeBack({ priority: 0, available: () => true, dismiss: navigate });
  try {
    show(() => <Themes />);
    trigger().click();
    await frames();
    const event = new CustomEvent("stoa-native-back", { cancelable: true });
    window.dispatchEvent(event);
    await frames();
    expect(event.defaultPrevented).toBe(true);
    expect(opened()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    remove();
  }
});

test("an open list closes when its surface is hidden", async () => {
  const active = signal(true);
  show(() => (
    <SurfaceActivity.Provider value={active}>
      <Themes />
    </SurfaceActivity.Provider>
  ));
  trigger().click();
  await frames();
  expect(opened()).not.toBeNull();
  active.set(false);
  await frames();
  expect(opened()).toBeNull();
});

/** Gives `element` a fixed box, as layout would. */
function box(element: Element, x: number, y: number, width: number, height: number) {
  element.getBoundingClientRect = () => DOMRect.fromRect({ x, y, width, height });
}

test("a list opened by pointer puts the chosen item over the trigger's text; touch opens it below", async () => {
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
  show(() => <Themes />);
  box(trigger(), 904, 425, 176, 32);
  box(trigger().querySelector('[data-slot="select-value"]') as Element, 917, 433, 140, 16);
  trigger().click();
  // The list lays out where it lands: its second item's text 44px down a 104px tall list.
  const content = document.querySelector('[data-slot="select-content"]') as HTMLElement;
  const positioner = content.parentElement as HTMLElement;
  box(positioner, 0, 0, 176, 104);
  box(option("라이트")?.firstElementChild as Element, 12, 44, 100, 16);
  await frames();
  expect(content.dataset.alignTrigger).toBe("true");
  expect(positioner.style.position).toBe("fixed");
  expect(positioner.style.left).toBe("905px");
  // The item's text center (52px down the list) meets the value's (441px): 389px, less the margin.
  expect(positioner.style.top).toBe("379px");
  expect(positioner.dataset.side).toBe("none");
  key("Escape", content);
  await frames();

  document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
  // A tap's click counts one press; a click with none is a keyboard's.
  trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  await frames();
  const touched = document.querySelector('[data-slot="select-content"][data-open]')?.parentElement;
  expect(touched?.style.position).toBe("absolute");
  document.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
});
