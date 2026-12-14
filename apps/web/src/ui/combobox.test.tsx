// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerNativeBack } from "../native-back";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from "./combobox";
import { SurfaceActivity } from "./surface";

const FRUITS = ["Apple", "Banana", "Cherry"];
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

const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const option = (name: string) => options().find((element) => element.textContent === name);
const opened = () => document.querySelector('[data-slot="combobox-content"][data-open]');
const input = () => document.querySelector('input[role="combobox"]') as HTMLInputElement;

function type(text: string) {
  const field = input();
  field.value = text;
  field.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }),
  );
}

function key(name: string, target: Element = input()) {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

async function back() {
  const event = new CustomEvent("stoa-native-back", { cancelable: true });
  window.dispatchEvent(event);
  await frames();
  return event.defaultPrevented;
}

/** A searchable select: the trigger shows the chosen fruit, the popup holds the search field. */
function Fruits(props: { onValueChange?: (value: string) => void; modal?: boolean }) {
  const value = signal<string | null>("Banana");
  return (
    <Combobox
      modal={props.modal}
      items={FRUITS}
      value={value}
      onValueChange={(next: string) => {
        value.set(next);
        props.onValueChange?.(next);
      }}
      defaultOpen
      autoHighlight
    >
      <ComboboxTrigger aria-label="Fruit">
        <ComboboxValue />
      </ComboboxTrigger>
      <ComboboxContent>
        <ComboboxInput placeholder="Search fruit" />
        <ComboboxEmpty>No fruit</ComboboxEmpty>
        <ComboboxList>
          {(fruit) => <ComboboxItem value={fruit}>{String(fruit)}</ComboboxItem>}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

test("filters its items as the user types and says when nothing matches", async () => {
  show(() => <Fruits />);
  await frames();
  expect(options().map((element) => element.textContent)).toEqual(FRUITS);
  expect(document.body.textContent).not.toContain("No fruit");
  type("ch");
  expect(options().map((element) => element.textContent)).toEqual(["Cherry"]);
  type("zz");
  expect(options()).toEqual([]);
  expect(document.body.textContent).toContain("No fruit");
});

test("marks the chosen item, highlights it as the list opens and picks the highlighted one with Enter", async () => {
  const change = vi.fn();
  show(() => <Fruits onValueChange={change} />);
  await frames();
  expect(option("Banana")?.getAttribute("aria-selected")).toBe("true");
  expect(option("Banana")?.querySelector("svg")).not.toBeNull();
  expect(option("Apple")?.querySelector("svg")).toBeNull();
  expect(option("Banana")?.hasAttribute("data-highlighted")).toBe(true);
  expect(document.activeElement).toBe(input());
  type("che");
  expect(option("Cherry")?.hasAttribute("data-highlighted")).toBe(true);
  expect(input().getAttribute("aria-activedescendant")).toBe(option("Cherry")?.id);
  key("Enter");
  expect(change).toHaveBeenCalledWith("Cherry");
  await frames();
  expect(opened()).toBeNull();
  expect(document.querySelector('[data-slot="combobox-value"]')?.textContent).toBe("Cherry");
});

test("the arrow keys move the highlight and a hovered item takes it", async () => {
  show(() => <Fruits />);
  await frames();
  key("ArrowDown");
  expect(option("Cherry")?.hasAttribute("data-highlighted")).toBe(true);
  key("ArrowUp");
  key("ArrowUp");
  expect(option("Apple")?.hasAttribute("data-highlighted")).toBe(true);
  option("Cherry")?.dispatchEvent(
    new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
  );
  expect(option("Cherry")?.hasAttribute("data-highlighted")).toBe(true);
  expect(option("Apple")?.hasAttribute("data-highlighted")).toBe(false);
});

test("draws its items as 32px menu rows on the translucent menu layer", async () => {
  show(() => <Fruits />);
  await frames();
  const item = option("Apple") as HTMLElement;
  expect(item.dataset.slot).toBe("combobox-item");
  expect(item.className).toContain("min-h-8");
  expect(item.className).toContain("rounded-md");
  const popup = document.querySelector('[data-slot="combobox-content"]') as HTMLElement;
  expect(popup.className).toContain("rounded-xl");
  expect(popup.className).toContain("bg-popover/90");
  expect(popup.className).toContain("backdrop-blur-xl");
  expect(input().dataset.slot).toBe("input");
});

test("closing empties the search, and the list reopens with every item", async () => {
  show(() => <Fruits />);
  await frames();
  type("ch");
  key("Escape");
  await frames();
  expect(opened()).toBeNull();
  (document.querySelector('[data-slot="combobox-trigger"]') as HTMLButtonElement).click();
  await frames();
  expect(input().value).toBe("");
  expect(options().map((element) => element.textContent)).toEqual(FRUITS);
});

test("Android Back closes an open list before anything below it", async () => {
  const navigate = vi.fn();
  const remove = registerNativeBack({ priority: 0, available: () => true, dismiss: navigate });
  try {
    show(() => <Fruits />);
    await frames();
    expect(opened()).not.toBeNull();
    expect(await back()).toBe(true);
    expect(opened()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    remove();
  }
});

test("an inline list filters and picks in place and leaves Back to what holds it", async () => {
  const change = vi.fn();
  const navigate = vi.fn();
  const remove = registerNativeBack({ priority: 0, available: () => true, dismiss: navigate });
  try {
    show(() => (
      <Combobox items={FRUITS} inline onValueChange={change} autoHighlight>
        <ComboboxInput placeholder="Search fruit" />
        <ComboboxList>
          {(fruit) => <ComboboxItem value={fruit}>{String(fruit)}</ComboboxItem>}
        </ComboboxList>
      </Combobox>
    ));
    await frames();
    expect(options().map((element) => element.textContent)).toEqual(FRUITS);
    type("ban");
    expect(options().map((element) => element.textContent)).toEqual(["Banana"]);
    (option("Banana") as HTMLElement).click();
    expect(change).toHaveBeenCalledWith("Banana", expect.anything());
    expect(options().length).toBe(1);
    expect(await back()).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
  } finally {
    remove();
  }
});

/** The visually hidden buttons that close a list for screen readers, by their name. */
const dismissButtons = (name: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).filter(
    (element) => element.getAttribute("aria-label") === name,
  );

test("a modal list's hidden close buttons for screen readers are named 닫기 and close it", async () => {
  show(() => <Fruits modal />);
  await frames();
  expect(dismissButtons("Dismiss")).toEqual([]);
  expect(dismissButtons("닫기").length).toBe(2);
  dismissButtons("닫기")[0]?.click();
  await frames();
  expect(opened()).toBeNull();
});

test("a list anchored to its field puts a hidden close button 닫기 beside that field", async () => {
  show(() => (
    <div>
      <Combobox items={FRUITS} defaultOpen>
        <ComboboxInput aria-label="Fruit" />
        <ComboboxContent>
          <ComboboxList>
            {(fruit) => <ComboboxItem value={fruit}>{String(fruit)}</ComboboxItem>}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  ));
  await frames();
  expect(opened()).not.toBeNull();
  expect(
    dismissButtons("닫기").some((button) => button.parentElement === input().parentElement),
  ).toBe(true);
});

test("a caller that filters draws its own rows; the list without a field moves with the keys", async () => {
  const change = vi.fn();
  show(() => (
    <Combobox
      items={["low", "high"]}
      filteredItems={["low", "high"]}
      value="low"
      defaultOpen
      onValueChange={change}
    >
      <button type="button" id="control">
        Thinking
      </button>
      <ComboboxContent anchor={() => document.getElementById("control")}>
        <ComboboxList>
          <ComboboxItem value="low">낮음</ComboboxItem>
          <ComboboxItem value="high">높음</ComboboxItem>
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  ));
  await frames();
  const list = document.querySelector('[data-slot="combobox-list"]') as HTMLElement;
  expect(option("낮음")?.hasAttribute("data-highlighted")).toBe(true);
  key("ArrowDown", list);
  key("Enter", list);
  expect(change).toHaveBeenCalledWith("high", expect.anything());
});

test("an open list closes when its surface is hidden", async () => {
  const active = signal(true);
  show(() => (
    <SurfaceActivity.Provider value={active}>
      <Fruits />
    </SurfaceActivity.Provider>
  ));
  await frames();
  expect(opened()).not.toBeNull();
  active.set(false);
  await frames();
  expect(opened()).toBeNull();
});
