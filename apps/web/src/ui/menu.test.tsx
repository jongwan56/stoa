// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { Button } from "./button";
import {
  ContextMenu,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./menu";

/** Waits for the animation frames a popup uses to move focus, then for promises they started. */
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
}

const key = (target: Element | null, key: string) =>
  target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const items = () => [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')];

test("choosing an item runs it, closes the menu and returns focus to the trigger", async () => {
  const chosen: string[] = [];
  show(() => (
    <DropdownMenu>
      <DropdownMenuTrigger>
        {(trigger) => <Button {...trigger}>Actions</Button>}
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onClick={() => chosen.push("copy")}>Copy</DropdownMenuItem>
        <DropdownMenuItem disabled>Paste</DropdownMenuItem>
        <DropdownMenuItem onClick={() => chosen.push("delete")}>Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  const trigger = document.querySelector("button") as HTMLButtonElement;
  trigger.focus();
  // A mouse press, not a keyboard activation, which would focus the first item.
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  await frames();
  const menu = document.querySelector('[role="menu"]') as HTMLElement;
  expect(document.activeElement).toBe(menu);
  key(menu, "ArrowDown");
  expect(document.activeElement?.textContent).toBe("Copy");
  key(document.activeElement, "ArrowDown");
  // The disabled item is skipped.
  expect(document.activeElement?.textContent).toBe("Delete");
  key(document.activeElement, "Enter");
  await frames();
  expect(chosen).toEqual(["delete"]);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("ArrowDown on the trigger opens the menu on its first item, typing jumps to an item", async () => {
  show(() => (
    <DropdownMenu>
      <DropdownMenuTrigger>{(trigger) => <Button {...trigger}>Open</Button>}</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Alpha</DropdownMenuItem>
        <DropdownMenuItem>Beta</DropdownMenuItem>
        <DropdownMenuItem>Gamma</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  key(document.querySelector("button"), "ArrowDown");
  await frames();
  expect(document.activeElement?.textContent).toBe("Alpha");
  key(document.activeElement, "g");
  expect(document.activeElement?.textContent).toBe("Gamma");
  key(document.activeElement, "End");
  key(document.activeElement, "ArrowDown");
  expect(document.activeElement?.textContent).toBe("Alpha");
});

test("checkbox and radio items change without closing the menu", async () => {
  const checked = signal(false);
  const sort = signal("name");
  show(() => (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>{(trigger) => <Button {...trigger}>View</Button>}</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuCheckboxItem checked={checked} onCheckedChange={(next) => checked.set(next)}>
          Hidden files
        </DropdownMenuCheckboxItem>
        <DropdownMenuRadioGroup value={sort} onValueChange={(next) => sort.set(next)}>
          <DropdownMenuRadioItem value="name">Name</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="date">Date</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  await frames();
  const [hidden, , date] = items();
  hidden?.click();
  date?.click();
  expect(checked()).toBe(true);
  expect(sort()).toBe("date");
  expect(hidden?.getAttribute("aria-checked")).toBe("true");
  expect(date?.getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

test("a submenu opens with ArrowRight and closes with ArrowLeft back on its trigger", async () => {
  const chosen: string[] = [];
  show(() => (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>{(trigger) => <Button {...trigger}>Split</Button>}</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Terminal</DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Agent</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onClick={() => chosen.push("claude")}>Claude</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  ));
  await frames();
  const subTrigger = document.querySelector(
    '[data-slot="dropdown-menu-sub-trigger"]',
  ) as HTMLElement;
  subTrigger.focus();
  key(subTrigger, "ArrowRight");
  await frames();
  expect(document.activeElement?.textContent).toBe("Claude");
  expect(subTrigger.getAttribute("aria-expanded")).toBe("true");
  key(document.activeElement, "ArrowLeft");
  await frames();
  expect(document.activeElement).toBe(subTrigger);
  expect(document.querySelectorAll('[role="menu"]').length).toBe(1);

  key(subTrigger, "ArrowRight");
  await frames();
  key(document.activeElement, "Enter");
  await frames();
  expect(chosen).toEqual(["claude"]);
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

test("a context menu opens at the point of a secondary click", async () => {
  show(() => (
    <ContextMenu>
      <ContextMenuTrigger>{(trigger) => <div {...trigger} id="surface" />}</ContextMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Copy</DropdownMenuItem>
      </DropdownMenuContent>
    </ContextMenu>
  ));
  const surface = document.getElementById("surface") as HTMLElement;
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 50,
  });
  surface.dispatchEvent(event);
  await frames();
  expect(event.defaultPrevented).toBe(true);
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await frames();
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

test("a held touch opens the context menu, and lifting that finger does not press the trigger", async () => {
  show(() => (
    <ContextMenu>
      <ContextMenuTrigger>{(trigger) => <div {...trigger} id="surface" />}</ContextMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Copy</DropdownMenuItem>
      </DropdownMenuContent>
    </ContextMenu>
  ));
  const surface = document.getElementById("surface") as HTMLElement;
  const touch = (type: string) => {
    const event = new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: type === "touchstart" ? [{ clientX: 5, clientY: 5 } as Touch] : [],
    });
    surface.dispatchEvent(event);
    return event;
  };
  vi.useFakeTimers();
  try {
    touch("touchstart");
    vi.advanceTimersByTime(200);
    expect(touch("touchend").defaultPrevented, "a tap stays a tap").toBe(false);
    touch("touchstart");
    vi.advanceTimersByTime(600);
    expect(touch("touchend").defaultPrevented).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  await frames();
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});
