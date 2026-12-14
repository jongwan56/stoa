// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SortableList } from "./sortable-list";

let container: HTMLElement;
let unmount: (() => void) | undefined;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  // Lay the rows out top to bottom in their current DOM order, 40px each.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const row = this.closest<HTMLElement>("[data-sortable-id]");
    const rows = [...container.querySelectorAll("[data-sortable-id]")];
    const top = row && container.contains(row) ? rows.indexOf(row) * 40 : 0;
    return {
      x: 0,
      y: top,
      width: 200,
      height: 40,
      top,
      left: 0,
      bottom: top + 40,
      right: 200,
      toJSON() {},
    };
  });
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const shown = () =>
  Array.from(
    container.querySelectorAll<HTMLElement>("[data-sortable-id]"),
    (row) => row.dataset.sortableId,
  );

/** A list whose order, like the App's, changes only when the Server confirms a reorder. */
function render() {
  const confirmed = signal<readonly string[]>(["a", "b", "c"]);
  const settles: Array<() => void> = [];
  const onReorder = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        // A fresh copy of the same order, as each render of the App passes.
        confirmed.set([...confirmed.peek()]);
        settles.push(resolve);
      }),
  );
  unmount = mount(
    <SortableList ids={confirmed} direction="vertical" onReorder={onReorder}>
      {(id, activator) => (
        <button type="button" ref={activator.ref} {...activator.props}>
          {id}
        </button>
      )}
    </SortableList>,
    container,
  );
  return {
    onReorder,
    confirm: (ids: string[]) => confirmed.set(ids),
    settle: async (index = 0) => {
      settles[index]?.();
      await settle();
    },
  };
}

function handle(id: string) {
  const element = container.querySelector<HTMLElement>(`[data-sortable-id="${id}"] button`);
  if (!element) throw new Error(`no row ${id}`);
  return element;
}

async function move(id: string, direction: "ArrowUp" | "ArrowDown") {
  const target = handle(id);
  target.focus();
  for (const [key, code] of [
    [" ", "Space"],
    [direction, direction],
    [" ", "Space"],
  ]) {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }),
    );
    await settle();
  }
}

test("a row's handle carries the sortable's role, state and instructions", () => {
  render();
  const button = handle("a");
  expect(button.getAttribute("role")).toBe("button");
  expect(button.getAttribute("tabindex")).toBe("0");
  expect(button.getAttribute("aria-roledescription")).toBe("sortable");
  expect(button.getAttribute("aria-disabled")).toBe("false");
  const described = document.getElementById(button.getAttribute("aria-describedby") ?? "");
  expect(described?.textContent).toContain("To pick up a draggable item");
});

test("a dropped row stays where it landed while the parent re-renders before confirmation", async () => {
  const list = render();
  await move("a", "ArrowDown");
  expect(list.onReorder).toHaveBeenCalledWith("a", 1);
  expect(shown()).toEqual(["b", "a", "c"]);

  list.confirm(["b", "a", "c"]);
  await list.settle();
  expect(shown()).toEqual(["b", "a", "c"]);
});

test("a reorder that ends without changing the confirmed order puts the row back", async () => {
  const list = render();
  await move("a", "ArrowDown");
  expect(shown()).toEqual(["b", "a", "c"]);
  await list.settle();
  expect(shown()).toEqual(["a", "b", "c"]);
});

test("a second drop before the first is confirmed keeps both moves", async () => {
  const list = render();
  await move("a", "ArrowDown");
  await move("c", "ArrowUp");
  expect(list.onReorder.mock.calls).toEqual([
    ["a", 1],
    ["c", 1],
  ]);
  expect(shown()).toEqual(["b", "c", "a"]);
  list.confirm(["b", "a", "c"]);
  await list.settle(0);
  expect(shown()).toEqual(["b", "c", "a"]);
  list.confirm(["b", "c", "a"]);
  await list.settle(1);
  expect(shown()).toEqual(["b", "c", "a"]);
});

test("rows added or removed by others while a reorder is pending still show", async () => {
  const list = render();
  await move("a", "ArrowDown");
  list.confirm(["a", "c", "d"]);
  expect(shown()).toEqual(["a", "c", "d"]);
});

function pointer(target: EventTarget, type: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 1 },
    pointerType: { value: "mouse" },
  });
  target.dispatchEvent(event);
  return event;
}

test("a mouse drag lifts the row after a short move, makes room and drops it", async () => {
  const list = render();
  const button = handle("a");
  const clicked = vi.fn();
  button.addEventListener("click", clicked);
  pointer(button, "pointerdown", 10, 20);
  pointer(document, "pointermove", 10, 24);
  // Not yet a drag: a press that hardly moves stays a click.
  expect(button.getAttribute("aria-pressed")).toBeNull();
  pointer(document, "pointermove", 10, 30);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  pointer(document, "pointermove", 10, 70);
  const row = container.querySelector<HTMLElement>('[data-sortable-id="a"]');
  expect(row?.className).toContain("sortable-dragging opacity-0");
  // The row below makes room by the dragged row's height.
  const below = container.querySelector<HTMLElement>('[data-sortable-id="b"]');
  expect(below?.style.transform).toBe("translate3d(0px, -40px, 0) scaleX(1) scaleY(1)");
  expect(below?.style.transition).toBe("transform 200ms ease");
  // The floating copy follows on the list's axis only.
  const copy = document.querySelector<HTMLElement>(".shadow-layer-drag")?.parentElement;
  expect(copy?.style.position).toBe("fixed");
  expect(copy?.style.transform).toBe("translate3d(0px, 50px, 0) scaleX(1) scaleY(1)");
  pointer(document, "pointerup", 10, 70);
  button.click();
  expect(clicked).not.toHaveBeenCalled();
  expect(list.onReorder).toHaveBeenCalledWith("a", 1);
  expect(shown()).toEqual(["b", "a", "c"]);
  expect(below?.style.transform).toBe("");
  expect(row?.className).not.toContain("sortable-dragging");
  await new Promise((resolve) => setTimeout(resolve, 60));
  button.click();
  expect(clicked).toHaveBeenCalledOnce();
});

test("Escape cancels a keyboard drag without reordering", async () => {
  const list = render();
  const button = handle("b");
  button.focus();
  button.dispatchEvent(
    new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }),
  );
  await settle();
  button.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true }),
  );
  button.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }),
  );
  await settle();
  expect(list.onReorder).not.toHaveBeenCalled();
  expect(shown()).toEqual(["a", "b", "c"]);
});

test("a touch long press drags the row", async () => {
  vi.useFakeTimers();
  try {
    const list = render();
    const button = handle("a");
    const touch = (type: string, y: number) =>
      new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: type === "touchend" ? [] : [{ identifier: 1, clientX: 10, clientY: y } as Touch],
      });
    button.dispatchEvent(touch("touchstart", 20));
    vi.advanceTimersByTime(300);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    button.dispatchEvent(touch("touchmove", 70));
    button.dispatchEvent(touch("touchend", 70));
    expect(list.onReorder).toHaveBeenCalledWith("a", 1);
  } finally {
    vi.useRealTimers();
  }
});

/** A list whose rows a pointer can carry to the right of it, above y = 60. */
function renderTransfer() {
  const onReorder = vi.fn();
  const transfer = {
    target: vi.fn((_id: string, point: { x: number; y: number }) =>
      point.x > 300 && point.y < 60 ? { to: "elsewhere" } : null,
    ),
    track: vi.fn(),
    drop: vi.fn(),
    landing: vi.fn(() => null),
    scrollers: vi.fn(() => []),
  };
  unmount = mount(
    <SortableList
      ids={["a", "b", "c"]}
      direction="vertical"
      onReorder={onReorder}
      transfer={transfer}
    >
      {(id, activator) => (
        <button type="button" ref={activator.ref} {...activator.props}>
          {id}
        </button>
      )}
    </SortableList>,
    container,
  );
  return { onReorder, transfer };
}

test("a pointer carries a row out of the list to a transfer's target", async () => {
  const { onReorder, transfer } = renderTransfer();
  const button = handle("a");
  pointer(button, "pointerdown", 10, 20);
  pointer(document, "pointermove", 10, 30);
  expect(transfer.track).toHaveBeenLastCalledWith({ id: "a", target: null });
  pointer(document, "pointermove", 400, 50);
  expect(transfer.target).toHaveBeenLastCalledWith("a", { x: 400, y: 50 });
  expect(transfer.track).toHaveBeenLastCalledWith({ id: "a", target: { to: "elsewhere" } });
  // Off the list, the copy floats 12px below and right of the pointer and the rows rest.
  const copy = document.querySelector<HTMLElement>(".shadow-layer-drag")?.parentElement;
  expect(copy?.style.transform).toBe("translate3d(412px, 62px, 0) scaleX(1) scaleY(1)");
  const below = container.querySelector<HTMLElement>('[data-sortable-id="b"]');
  expect(below?.style.transform).toBe("translate3d(0px, 0px, 0) scaleX(1) scaleY(1)");
  pointer(document, "pointerup", 400, 50);
  expect(transfer.drop).toHaveBeenCalledExactlyOnceWith("a", { to: "elsewhere" });
  expect(transfer.track).toHaveBeenLastCalledWith(null);
  expect(onReorder).not.toHaveBeenCalled();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(transfer.landing).toHaveBeenCalledExactlyOnceWith("a", { to: "elsewhere" });
});

test("a row let go off the list away from any target goes back", async () => {
  const { onReorder, transfer } = renderTransfer();
  const button = handle("a");
  pointer(button, "pointerdown", 10, 20);
  pointer(document, "pointermove", 10, 30);
  pointer(document, "pointermove", 400, 110);
  expect(transfer.track).toHaveBeenLastCalledWith({ id: "a", target: null });
  pointer(document, "pointerup", 400, 110);
  expect(transfer.drop).not.toHaveBeenCalled();
  expect(onReorder).not.toHaveBeenCalled();
  expect(shown()).toEqual(["a", "b", "c"]);
});

test("content scrolling under a still pointer carries the row to what is under it now", async () => {
  const { transfer } = renderTransfer();
  let scrolled = false;
  transfer.target.mockImplementation((_id, point) =>
    point.x > 300 && point.y < 60 ? { to: scrolled ? "below" : "elsewhere" } : null,
  );
  const button = handle("a");
  pointer(button, "pointerdown", 10, 20);
  pointer(document, "pointermove", 10, 30);
  pointer(document, "pointermove", 400, 50);
  expect(transfer.track).toHaveBeenLastCalledWith({ id: "a", target: { to: "elsewhere" } });
  scrolled = true;
  container.dispatchEvent(new Event("scroll"));
  expect(transfer.track).toHaveBeenLastCalledWith({ id: "a", target: { to: "below" } });
  pointer(document, "pointerup", 400, 50);
  expect(transfer.drop).toHaveBeenCalledExactlyOnceWith("a", { to: "below" });
});

test("one quick move past the threshold and a release carry the row to the target there", () => {
  const { transfer } = renderTransfer();
  pointer(handle("a"), "pointerdown", 10, 20);
  pointer(document, "pointermove", 400, 50);
  pointer(document, "pointerup", 400, 50);
  expect(transfer.drop).toHaveBeenCalledExactlyOnceWith("a", { to: "elsewhere" });
});
