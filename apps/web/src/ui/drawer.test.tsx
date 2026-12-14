// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Button } from "./button";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  type DrawerPull,
  DrawerTitle,
  DrawerTrigger,
} from "./drawer";

/** Waits for the animation frames a popup uses to move focus, then for promises they started. */
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
let dispose: (() => void) | undefined;

beforeEach(() => {
  // jsdom lays nothing out; every drawer is 600px tall and 320px wide.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() =>
    DOMRect.fromRect({ x: 0, y: 0, width: 320, height: 600 }),
  );
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
  return container;
}

function pointer(target: EventTarget, type: string, x: number, y: number) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      isPrimary: true,
      pointerType: "touch",
    }),
  );
}

/** A finger dragging from `fromY` to `toY` in steps, released at `toY`. */
function drag(target: Element, fromY: number, toY: number, x = 100) {
  pointer(target, "pointerdown", x, fromY);
  for (let step = 1; step <= 6; step++)
    pointer(target, "pointermove", x, fromY + ((toY - fromY) * step) / 6);
  pointer(target, "pointerup", x, toY);
}

const content = () => document.querySelector('[data-slot="drawer-content"]') as HTMLElement;

test("a drawer opens from its trigger as a modal with its handle, title and close button", async () => {
  show(() => (
    <Drawer>
      <DrawerTrigger>{(trigger) => <Button {...trigger}>Open</Button>}</DrawerTrigger>
      <DrawerContent>
        <DrawerTitle>Models</DrawerTitle>
        <p id="body">body</p>
      </DrawerContent>
    </Drawer>
  ));
  (document.querySelector("button") as HTMLButtonElement).click();
  await frames();
  const popup = content();
  expect(popup.getAttribute("role")).toBe("dialog");
  expect(popup.getAttribute("aria-modal")).toBe("true");
  expect(popup.dataset.side).toBe("bottom");
  expect(popup.hasAttribute("data-open")).toBe(true);
  expect(popup.getAttribute("aria-labelledby")).toBe(document.querySelector("h2")?.id);
  expect(popup.querySelector('[aria-hidden="true"].rounded-full')).not.toBeNull();
  expect(document.querySelector('[data-slot="drawer-overlay"]')).not.toBeNull();
  (popup.querySelector('[data-slot="drawer-close"]') as HTMLButtonElement).click();
  await frames();
  expect(content()).toBeNull();
});

test("a press on the backdrop and DrawerClose both close it", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)}>
      <DrawerContent showCloseButton={false}>
        <DrawerTitle>Sheet</DrawerTitle>
        <DrawerClose>Done</DrawerClose>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  expect(document.querySelector('[data-slot="drawer-close"]')?.textContent).toBe("Done");
  (document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement).dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true }),
  );
  expect(open()).toBe(false);
  open.set(true);
  await frames();
  (document.querySelector('[data-slot="drawer-close"]') as HTMLButtonElement).click();
  expect(open()).toBe(false);
});

test("dragged down past half its height it closes; a short drag springs back", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)} swipeDirection="down">
      <DrawerContent>
        <DrawerTitle>Sheet</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  pointer(popup, "pointerdown", 100, 100);
  pointer(popup, "pointermove", 100, 150);
  expect(popup.hasAttribute("data-swiping")).toBe(true);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-y")).toBe("50px");
  pointer(popup, "pointerup", 100, 150);
  expect(open()).toBe(true);
  expect(popup.hasAttribute("data-swiping")).toBe(false);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-y")).toBe("0px");

  drag(popup, 100, 450);
  expect(open()).toBe(false);
});

test("a drag up on a drawer without detents resists instead of moving freely", async () => {
  show(() => (
    <Drawer defaultOpen>
      <DrawerContent>
        <DrawerTitle>Sheet</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  pointer(popup, "pointerdown", 100, 300);
  pointer(popup, "pointermove", 100, 200);
  const movement = Number.parseFloat(popup.style.getPropertyValue("--drawer-swipe-movement-y"));
  expect(movement).toBeLessThan(0);
  expect(movement).toBeGreaterThan(-100);
  pointer(popup, "pointerup", 100, 200);
});

test("a quick swipe towards the edge from the larger snap point past the first one closes", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)} snapPoints={["300px", "600px"]}>
      <DrawerContent>
        <DrawerTitle>Tool</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  drag(popup, 300, 20);
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("0px");
  // Each move takes 20ms, so the finger lets go moving fast.
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 20));
  drag(popup, 20, 60);
  // A short one goes on to the first snap point,
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("300px");
  expect(open()).toBe(true);
  drag(popup, 300, 20);
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("0px");
  // and one that carries past it closes the drawer.
  drag(popup, 20, 590);
  expect(open()).toBe(false);
});

test("a drawer rests at its snap point by the size it is laid out at", async () => {
  const resized: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  const height = { value: 0 };
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(() =>
    DOMRect.fromRect({ x: 0, y: 0, width: 320, height: height.value }),
  );
  show(() => (
    <Drawer open snapPoints={["300px", "600px"]}>
      <DrawerContent>
        <DrawerTitle>Tool</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  // Not yet laid out as it is made.
  expect(content().style.getPropertyValue("--drawer-snap-point-offset")).toBe("0px");
  height.value = 600;
  for (const callback of resized) callback();
  expect(content().style.getPropertyValue("--drawer-snap-point-offset")).toBe("300px");
  vi.unstubAllGlobals();
});

test("with snap points it opens at the first, rests at the nearest and closes below the first", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)} snapPoints={["300px", "600px"]}>
      <DrawerContent>
        <DrawerTitle>Tool</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  // 600px tall, showing 300px: offset by the other 300px.
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("300px");
  // The screen behind dims only as the drawer rises to its largest snap point.
  const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement;
  expect(backdrop.style.getPropertyValue("--drawer-swipe-progress")).toBe("1");
  drag(popup, 300, 20);
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("0px");
  expect(backdrop.style.getPropertyValue("--drawer-swipe-progress")).toBe("0");
  expect(open()).toBe(true);
  // A small drag down stays at the larger detent.
  drag(popup, 20, 80);
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("0px");
  // Back to the first, then past it to close.
  drag(popup, 20, 300);
  expect(popup.style.getPropertyValue("--drawer-snap-point-offset")).toBe("300px");
  drag(popup, 300, 590);
  expect(open()).toBe(false);
});

test("content that can still scroll keeps the drag", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)}>
      <DrawerContent>
        <DrawerTitle>Sheet</DrawerTitle>
        <div id="list" style="overflow-y: auto">
          <p id="row">row</p>
        </div>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const list = document.getElementById("list") as HTMLElement;
  Object.defineProperty(list, "scrollHeight", { value: 1000 });
  Object.defineProperty(list, "clientHeight", { value: 200 });
  list.scrollTop = 120;
  drag(document.getElementById("row") as HTMLElement, 100, 500);
  expect(open()).toBe(true);
  expect(content().hasAttribute("data-swiping")).toBe(false);
  list.scrollTop = 0;
  drag(document.getElementById("row") as HTMLElement, 100, 500);
  expect(open()).toBe(false);
});

test("a left drawer closes when swiped left and a page pull opens it", async () => {
  // A real browser only measures the drawer once its portal has inserted it.
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.isConnected ? DOMRect.fromRect({ width: 320, height: 600 }) : DOMRect.fromRect();
  });
  const open = signal(false);
  let pull: DrawerPull | undefined;
  show(() => (
    <Drawer
      open={open}
      onOpenChange={(next) => open.set(next)}
      swipeDirection="left"
      pullRef={(handle) => {
        pull = handle;
      }}
    >
      <DrawerContent side="left">
        <DrawerTitle>Navigation</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  const finger = new Event("touchmove");
  expect(pull?.begin(finger, 0)).toBe(true);
  pull?.follow(finger, 50);
  expect(open()).toBe(true);
  expect(content().style.getPropertyValue("--drawer-swipe-movement-x")).toBe("-270px");
  const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement;
  expect(backdrop.style.getPropertyValue("--drawer-swipe-progress")).toBe("0.84375");
  pull?.follow(finger, 240);
  expect(content().style.getPropertyValue("--drawer-swipe-movement-x")).toBe("-80px");
  pull?.finish(new Event("touchend"));
  expect(open()).toBe(true);
  // An open drawer is not pulled open again.
  expect(pull?.begin(finger, 0)).toBe(false);
  await frames();

  const popup = content();
  pointer(popup, "pointerdown", 300, 300);
  for (let x = 280; x >= 60; x -= 40) pointer(popup, "pointermove", x, 300);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-x")).toBe("-220px");
  pointer(popup, "pointerup", 60, 300);
  expect(open()).toBe(false);
});

test("a side drawer stays against its edge when dragged back past fully open", async () => {
  show(() => (
    <Drawer defaultOpen swipeDirection="left">
      <DrawerContent side="left">
        <DrawerTitle>Navigation</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  pointer(popup, "pointerdown", 150, 300);
  pointer(popup, "pointermove", 100, 300);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-x")).toBe("-50px");
  pointer(popup, "pointermove", 225, 300);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-x")).toBe("0px");
  pointer(popup, "pointerup", 225, 300);
});

test("a backdrop swipe tracks the finger, then settles or closes on release", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open} onOpenChange={(next) => open.set(next)} swipeDirection="left" swipeBackdrop>
      <DrawerContent side="left">
        <DrawerTitle>Navigation</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const popup = content();
  const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const move = (x: number, y = 300) => {
    pointer(backdrop, "pointermove", x, y);
    backdrop.dispatchEvent(
      new TouchEvent("touchmove", {
        bubbles: true,
        cancelable: true,
        touches: [{ clientX: x, clientY: y } as Touch],
      }),
    );
  };
  pointer(backdrop, "pointerdown", 380, 300);
  move(379, 350);
  pointer(backdrop, "pointerup", 379, 350);
  expect(open()).toBe(true);
  expect(popup.hasAttribute("data-swiping")).toBe(false);

  pointer(backdrop, "pointerdown", 380, 300);
  move(360);
  now += 20;
  move(340);
  expect(open()).toBe(true);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-x")).toBe("-40px");
  expect(backdrop.style.getPropertyValue("--drawer-swipe-progress")).toBe("0.125");
  now += 150;
  pointer(backdrop, "pointerup", 340, 300);
  expect(open()).toBe(true);
  expect(popup.style.getPropertyValue("--drawer-swipe-movement-x")).toBe("0px");

  pointer(backdrop, "pointerdown", 380, 300);
  move(360);
  now += 20;
  move(320);
  expect(open()).toBe(true);
  pointer(backdrop, "pointerup", 320, 300);
  expect(open()).toBe(false);
});

test("a short, slow pull lets the drawer close again", async () => {
  const open = signal(false);
  let pull: DrawerPull | undefined;
  show(() => (
    <Drawer
      open={open}
      onOpenChange={(next) => open.set(next)}
      swipeDirection="left"
      pullRef={(handle) => {
        pull = handle;
      }}
    >
      <DrawerContent side="left">
        <DrawerTitle>Navigation</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  let now = 0;
  vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => now);
  now += 50;
  const finger = new Event("touchmove");
  pull?.begin(finger, 0);
  pull?.follow(finger, 50);
  expect(open()).toBe(true);
  now += 150;
  pull?.finish(new Event("touchend"));
  expect(open()).toBe(false);
});

test("onOpenChangeComplete reports once the drawer has opened and once it has left", async () => {
  const open = signal(false);
  const completed: boolean[] = [];
  show(() => (
    <Drawer
      open={open}
      onOpenChange={(next) => open.set(next)}
      onOpenChangeComplete={(next) => completed.push(next)}
    >
      <DrawerContent>
        <DrawerTitle>Sheet</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  open.set(true);
  await frames();
  open.set(false);
  await frames();
  expect(completed).toEqual([true, false]);
});

test("a drawer opened over another sheet keeps its backdrop clear, and a press on it still closes it", async () => {
  const changes: boolean[] = [];
  show(() => (
    <Drawer defaultOpen nested onOpenChange={(open) => changes.push(open)}>
      <DrawerContent>
        <DrawerTitle>모드</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement;
  expect(backdrop.className).toContain("bg-transparent");
  backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  expect(changes).toEqual([false]);
});

test("a closing drawer's backdrop lets presses through to what it uncovers", async () => {
  const open = signal(true);
  show(() => (
    <Drawer open={open}>
      <DrawerContent>
        <DrawerTitle>첨부 추가</DrawerTitle>
      </DrawerContent>
    </Drawer>
  ));
  await frames();
  const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement;
  expect(backdrop.style.pointerEvents).toBe("");
  open.set(false);
  expect(backdrop.style.pointerEvents).toBe("none");
});
