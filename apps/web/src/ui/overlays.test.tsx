// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { Button } from "./button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Tooltip } from "./tooltip";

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
  return container;
}

test("a dialog opens from its trigger, takes focus, and gives it back on Escape", async () => {
  const changes: boolean[] = [];
  show(() => (
    <Dialog onOpenChange={(open) => changes.push(open)}>
      <DialogTrigger>{(trigger) => <Button {...trigger}>Open</Button>}</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename</DialogTitle>
        <input aria-label="Name" />
      </DialogContent>
    </Dialog>
  ));
  const trigger = document.querySelector("button") as HTMLButtonElement;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  trigger.focus();
  trigger.click();
  await frames();
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  expect(dialog.getAttribute("aria-labelledby")).toBe(document.querySelector("h2")?.id);
  expect(dialog.hasAttribute("data-open")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(document.querySelector("input"));

  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await frames();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(changes).toEqual([true, false]);
});

test("a press on the backdrop closes a dialog but not an alert dialog", async () => {
  const dialogOpen = signal(true);
  const alertOpen = signal(true);
  show(() => [
    <Dialog open={dialogOpen} onOpenChange={(open) => dialogOpen.set(open)}>
      <DialogContent>
        <DialogTitle>Plain</DialogTitle>
      </DialogContent>
    </Dialog>,
  ]);
  await frames();
  const backdrop = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement;
  backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(dialogOpen()).toBe(false);
  dispose?.();

  show(() => (
    <AlertDialog open={alertOpen} onOpenChange={(open) => alertOpen.set(open)}>
      <AlertDialogContent>
        <AlertDialogTitle>Delete?</AlertDialogTitle>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
      </AlertDialogContent>
    </AlertDialog>
  ));
  await frames();
  const overlay = document.querySelector('[data-slot="alert-dialog-overlay"]') as HTMLElement;
  overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(alertOpen()).toBe(true);
  (document.querySelector('[data-slot="alert-dialog-cancel"]') as HTMLButtonElement).click();
  expect(alertOpen()).toBe(false);
});

test("Tab stays inside a modal dialog", async () => {
  show(() => (
    <Dialog defaultOpen>
      <DialogContent showCloseButton={false}>
        <DialogTitle>Two</DialogTitle>
        <button type="button">first</button>
        <button type="button">last</button>
      </DialogContent>
    </Dialog>
  ));
  await frames();
  const [first, last] = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
  last?.focus();
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  last?.dispatchEvent(tab);
  expect(tab.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(first);
});

test("a popover closes on a press outside and stays open for one inside", async () => {
  show(() => (
    <div>
      <p id="outside">outside</p>
      <Popover>
        <PopoverTrigger>{(trigger) => <Button {...trigger}>More</Button>}</PopoverTrigger>
        <PopoverContent>
          <p id="inside">inside</p>
        </PopoverContent>
      </Popover>
    </div>
  ));
  (document.querySelector("button") as HTMLButtonElement).click();
  await frames();
  document
    .getElementById("inside")
    ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  expect(document.getElementById("inside")).not.toBeNull();
  document
    .getElementById("outside")
    ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await frames();
  expect(document.getElementById("inside")).toBeNull();
});

test("a tap outside closes a popover on the press it makes, which lands on what it covered no longer", async () => {
  const changes: boolean[] = [];
  show(() => (
    <div>
      <p id="outside">outside</p>
      <Popover onOpenChange={(open) => changes.push(open)}>
        <PopoverTrigger>{(trigger) => <Button {...trigger}>More</Button>}</PopoverTrigger>
        <PopoverContent>
          <p id="inside">inside</p>
        </PopoverContent>
      </Popover>
    </div>
  ));
  (document.querySelector("button") as HTMLButtonElement).click();
  await frames();
  const outside = document.getElementById("outside") as HTMLElement;
  // The touch alone leaves the popover open, so it can still take the press the tap becomes.
  outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
  expect(changes).toEqual([true]);
  outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  expect(changes).toEqual([true, false]);
  // Leaving, the popup takes no press or focus.
  const positioner = document.getElementById("inside")?.closest("[inert]") as HTMLElement;
  expect(positioner.style.pointerEvents).toBe("none");
  await frames();
  expect(document.getElementById("inside")).toBeNull();
});

test("a touch that moves away from its point closes a popover at once", async () => {
  show(() => (
    <div>
      <p id="outside">outside</p>
      <Popover defaultOpen>
        <PopoverTrigger>{(trigger) => <Button {...trigger}>More</Button>}</PopoverTrigger>
        <PopoverContent>
          <p id="inside">inside</p>
        </PopoverContent>
      </Popover>
    </div>
  ));
  await frames();
  const outside = document.getElementById("outside") as HTMLElement;
  outside.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      pointerType: "touch",
      clientX: 10,
      clientY: 10,
    }),
  );
  outside.dispatchEvent(
    new TouchEvent("touchmove", {
      bubbles: true,
      touches: [{ clientX: 10, clientY: 40 } as Touch],
    }),
  );
  await frames();
  expect(document.getElementById("inside")).toBeNull();
});

test("a nested popover's press counts as inside its parent", async () => {
  show(() => (
    <Popover defaultOpen>
      <PopoverTrigger>{(trigger) => <Button {...trigger}>Outer</Button>}</PopoverTrigger>
      <PopoverContent>
        <p id="outer">outer</p>
        <Popover defaultOpen>
          <PopoverTrigger>{(trigger) => <Button {...trigger}>Inner</Button>}</PopoverTrigger>
          <PopoverContent>
            <p id="inner">inner</p>
          </PopoverContent>
        </Popover>
      </PopoverContent>
    </Popover>
  ));
  await frames();
  document
    .getElementById("inner")
    ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await frames();
  expect(document.getElementById("outer")).not.toBeNull();
  expect(document.getElementById("inner")).not.toBeNull();
  // Escape closes only the top layer.
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await frames();
  expect(document.getElementById("inner")).toBeNull();
  expect(document.getElementById("outer")).not.toBeNull();
});

test("a popover a separate mount opens from inside a dialog belongs to it", async () => {
  // The dialog's content is another mount.
  let holder: HTMLElement | undefined;
  show(() => (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogTitle>Features</DialogTitle>
        <div
          ref={(element) => {
            holder = element;
          }}
        />
      </DialogContent>
    </Dialog>
  ));
  await frames();
  const island = mount(
    () => (
      <Popover>
        <PopoverTrigger>{(trigger) => <Button {...trigger}>Fast</Button>}</PopoverTrigger>
        <PopoverContent>
          <button type="button" id="on">
            On
          </button>
        </PopoverContent>
      </Popover>
    ),
    holder as HTMLElement,
  );
  try {
    const fast = [...document.querySelectorAll("button")].find((b) => b.textContent === "Fast");
    fast?.click();
    await frames();
    const on = document.getElementById("on") as HTMLButtonElement;
    // Focus may move into it, and a press in it leaves the dialog open.
    on.focus();
    expect(document.activeElement).toBe(on);
    on.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await frames();
    expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
    // Escape closes the popover first.
    on.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await frames();
    expect(document.getElementById("on")).toBeNull();
    expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
  } finally {
    island();
  }
});

test("a tooltip opens after resting on its trigger and closes on leave", async () => {
  vi.useFakeTimers();
  try {
    show(() => (
      <Tooltip content="Copy" delay={300}>
        {(trigger) => (
          <button type="button" {...trigger}>
            copy
          </button>
        )}
      </Tooltip>
    ));
    const button = document.querySelector("button") as HTMLButtonElement;
    button.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" }));
    vi.advanceTimersByTime(299);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Copy");
    expect(button.getAttribute("aria-describedby")).toBe(
      document.querySelector('[role="tooltip"]')?.id,
    );
    button.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
