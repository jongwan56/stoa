/**
 * A list whose rows the user reorders by dragging them: with a mouse or pen after a short move, on
 * a touch screen after a long press, or from the keyboard with Space, the arrow keys and Space
 * again. A floating copy of the row follows the pointer while the rows around it make room, and on
 * release the copy settles into the row's new place. The new order shows at once and stays until
 * every reorder the list started has settled, so the rows never jump back before the Server
 * confirms a move. A list with a transfer also lets a pointer carry a row out of it to targets
 * elsewhere on the page.
 */
import {
  type Child,
  computed,
  For,
  type MaybeAccessor,
  onCleanup,
  Portal,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { dragAccessibility } from "@/ui/drag-accessibility";
import { SortableTouchSensor } from "./sortable-touch-sensor";

type Direction = "horizontal" | "vertical";
export interface Point {
  x: number;
  y: number;
}
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** What a row's drag handle spreads onto itself: its ARIA state, listeners and ref. */
export interface SortableActivator {
  props: Record<string, unknown>;
  ref: (element: HTMLElement) => void;
}

const overlayActivator: SortableActivator = { props: {}, ref: () => undefined };

/**
 * Where a pointer can carry a row out of its list. Targets are plain data, compared by value.
 * While the pointer is over a target, or away from the list's rows across its axis, the floating
 * copy floats beside the pointer and the rows rest in their places.
 */
export interface SortableTransfer<T> {
  /** The target outside the list under a viewport point, or null. */
  target(id: string, point: Point): T | null;
  /** Follows a pointer drag: its row and target from its start, then null once it ends. */
  track(drag: { id: string; target: T | null } | null): void;
  /** Moves the row to the target it was let go over. */
  drop(id: string, target: T): void | Promise<void>;
  /** The row's new place after a drop, which the copy settles into, or null to let it fade. */
  landing(id: string, target: T): Element | null;
  /** The scrolling containers of the targets, which a carried row scrolls near their edges. */
  scrollers(): Element[];
}

/** How far a mouse or pen moves before a press becomes a drag. */
const POINTER_DISTANCE = 6;
/** How long sorting transitions the rows that make room. */
const SORT_TRANSITION = "transform 200ms ease";
/** How the floating copy follows the keyboard. */
const KEYBOARD_TRANSITION = "transform 250ms ease";
const DROP_DURATION = 250;
/** How far below and right of the pointer a row carried off its list floats, so the mark of the
 * target under the pointer stays visible. */
const CARRY_GAP = 12;
/** The share of a scrolling ancestor, from its edge, in which a drag scrolls it. */
const SCROLL_THRESHOLD = 0.2;
const SCROLL_ACCELERATION = 10;
const SCROLL_INTERVAL_MS = 5;

const startCodes = ["Space", "Enter"];
const endCodes = ["Space", "Enter", "Tab"];
const arrowCodes = ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"];

function boxOf(element: Element): Box {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function transformString(point: Point): string {
  return `translate3d(${point.x ? Math.round(point.x) : 0}px, ${point.y ? Math.round(point.y) : 0}px, 0) scaleX(1) scaleY(1)`;
}

/** The pending order of the rows still shown, followed by any shown since it was made. */
function reconcile(order: readonly string[], ids: readonly string[]) {
  const present = new Set(ids);
  const kept = order.filter((id) => present.has(id));
  const known = new Set(kept);
  return [...kept, ...ids.filter((id) => !known.has(id))];
}

function arrayMove<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as T);
  return next;
}

/** The gap between a row and its neighbor along the list, as the list lays them out. */
function itemGap(rects: Box[], index: number, activeIndex: number, horizontal: boolean): number {
  const start = (rect: Box) => (horizontal ? rect.left : rect.top);
  const size = (rect: Box) => (horizontal ? rect.width : rect.height);
  const current = rects[index];
  const previous = rects[index - 1];
  const next = rects[index + 1];
  if (!current) return 0;
  if (activeIndex < index)
    return previous
      ? start(current) - (start(previous) + size(previous))
      : next
        ? start(next) - (start(current) + size(current))
        : 0;
  return next
    ? start(next) - (start(current) + size(current))
    : previous
      ? start(current) - (start(previous) + size(previous))
      : 0;
}

/** Where a row moves while another is dragged from `activeIndex` over `overIndex`. */
function displacement(
  rects: Box[],
  activeIndex: number,
  overIndex: number,
  index: number,
  horizontal: boolean,
): Point {
  const active = rects[activeIndex];
  if (!active) return { x: 0, y: 0 };
  const shift =
    (horizontal ? active.width : active.height) + itemGap(rects, index, activeIndex, horizontal);
  const along =
    index > activeIndex && index <= overIndex
      ? -shift
      : index < activeIndex && index >= overIndex
        ? shift
        : 0;
  return horizontal ? { x: along, y: 0 } : { x: 0, y: along };
}

/** The translation of a computed `transform`, or null when it has none. */
function parseTransform(value: string): Point | null {
  if (value.startsWith("matrix3d(")) {
    const parts = value.slice(9, -1).split(/,\s*/);
    return { x: Number(parts[12]), y: Number(parts[13]) };
  }
  if (value.startsWith("matrix(")) {
    const parts = value.slice(7, -1).split(/,\s*/);
    return { x: Number(parts[4]), y: Number(parts[5]) };
  }
  return null;
}

function center(rect: Box): Point {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/** The elements around `element` that scroll, nearest first. */
function scrollableAncestors(element: Element): Element[] {
  const found: Element[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`))
      found.push(node);
  }
  return found;
}

interface Drag {
  id: string;
  kind: "pointer" | "touch" | "keyboard";
  /** The row's box as the drag began. */
  rect: Box;
  /** Every row's box as the drag began, by id. */
  rects: Map<string, Box>;
  /** Scroll offsets of the scrolling ancestors as the drag began. */
  scrollers: { element: Element; left: number; top: number }[];
  /** Where the pointer began, for auto-scrolling. */
  origin: Point;
}

export function SortableList<T = never>(props: {
  ids: MaybeAccessor<readonly string[]>;
  direction: Direction;
  onReorder: (id: string, position: number) => void | Promise<void>;
  itemClassName?: (id: string) => string;
  children: (id: string, activator: SortableActivator) => Child;
  portalOverlay?: boolean;
  transfer?: SortableTransfer<T>;
}): Child {
  const horizontal = props.direction === "horizontal";
  // A drop shows its order at once and keeps it until every reorder it started has settled, so
  // renders before the Server confirms it never put the row back for a moment.
  const pending = signal<{ order: string[]; count: number } | null>(null);
  const ordered = computed(
    () => {
      const ids = read(props.ids);
      const current = pending();
      return current ? reconcile(current.order, ids) : [...ids];
    },
    { equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]) },
  );
  const accessibility = dragAccessibility();
  const drag = signal<Drag | null>(null);
  const delta = signal<Point>({ x: 0, y: 0 });
  const overId = signal<string | null>(null);
  /** The transfer target under the pointer, and whether the copy has left the list's lane. */
  const outside = signal<{ target: T | null; free: boolean }>({ target: null, free: false });
  /** Where the pointer of a drag a transfer follows last was. */
  let carriedAt: Point | null = null;
  /** The floating copy settling into place after a drop or cancel. */
  const dropping = signal<{ id: string; rect: Box; transform: Point; kind: Drag["kind"] } | null>(
    null,
  );
  const items = new Map<string, HTMLElement>();
  const activators = new Map<string, HTMLElement>();
  let overlay: HTMLElement | undefined;
  /** The sensor that owns the current press, pending or dragging. */
  let sensor: { cancel(): void } | null = null;

  const restrict = (point: Point): Point =>
    horizontal ? { x: point.x, y: 0 } : { x: 0, y: point.y };
  /** The copy's translation: along the list under the pointer, or beside the pointer once the row
   * is carried off the list. */
  const copyTransform = (current: Drag, offset: Point, carried: boolean): Point =>
    carried
      ? {
          x: current.origin.x + offset.x + CARRY_GAP - current.rect.left,
          y: current.origin.y + offset.y + CARRY_GAP - current.rect.top,
        }
      : restrict(offset);
  /** How far the rows moved under the drag by scrolling since it began. */
  const scrollOffset = (current: Drag): Point => {
    let x = 0;
    let y = 0;
    for (const scroller of current.scrollers) {
      x += scroller.element.scrollLeft - scroller.left;
      y += scroller.element.scrollTop - scroller.top;
    }
    return { x, y };
  };
  const rectsInOrder = (current: Drag): Box[] => {
    const offset = scrollOffset(current);
    return untrack(ordered).map((id) => {
      const rect = current.rects.get(id) ?? { left: 0, top: 0, width: 0, height: 0 };
      return { ...rect, left: rect.left - offset.x, top: rect.top - offset.y };
    });
  };

  /** The row whose center lies closest to the floating copy's. */
  const closest = (current: Drag, transform: Point): string | null => {
    const moved = restrict(transform);
    const target = center({
      ...current.rect,
      left: current.rect.left + moved.x,
      top: current.rect.top + moved.y,
    });
    const ids = untrack(ordered);
    const rects = rectsInOrder(current);
    let best: string | null = null;
    let distance = Number.POSITIVE_INFINITY;
    rects.forEach((rect, index) => {
      const point = center(rect);
      const next = Math.hypot(point.x - target.x, point.y - target.y);
      if (next < distance) {
        distance = next;
        best = ids[index] ?? null;
      }
    });
    return best;
  };

  const updateOver = (current: Drag) => {
    const next = outside.peek().free ? current.id : closest(current, delta.peek());
    if (next === overId.peek()) return;
    overId.set(next);
    accessibility.announce(accessibility.announcements.over(current.id, next));
  };

  function start(id: string, kind: Drag["kind"], origin: Point) {
    const element = items.get(id);
    if (!element) return false;
    const rects = new Map<string, Box>();
    for (const [rowId, row] of items) rects.set(rowId, boxOf(row));
    const current: Drag = {
      id,
      kind,
      rect: boxOf(element),
      rects,
      scrollers: scrollableAncestors(element).map((scroller) => ({
        element: scroller,
        left: scroller.scrollLeft,
        top: scroller.scrollTop,
      })),
      origin,
    };
    dropping.set(null);
    delta.set({ x: 0, y: 0 });
    overId.set(id);
    outside.set({ target: null, free: false });
    drag.set(current);
    accessibility.announce(accessibility.announcements.start(id));
    if (kind !== "keyboard" && props.transfer) {
      props.transfer.track({ id, target: null });
      // Content scrolling under a still pointer changes what lies under it.
      document.addEventListener("scroll", retargetOnScroll, { capture: true, passive: true });
    }
    return true;
  }

  function retargetOnScroll() {
    const current = drag.peek();
    if (!current) return;
    retarget(current);
    updateOver(current);
  }

  /** Finds the transfer target under the pointer's last place. */
  function retarget(current: Drag) {
    if (!carriedAt || !props.transfer) return;
    const target = props.transfer.target(current.id, carriedAt);
    if (JSON.stringify(target) !== JSON.stringify(outside.peek().target))
      props.transfer.track({ id: current.id, target });
    outside.set({ target, free: target !== null || offLane(current, carriedAt) });
  }

  /** Whether `point` lies away from the rows across the list's axis, by more than half a row. */
  function offLane(current: Drag, point: Point) {
    const rects = rectsInOrder(current);
    const slack = (horizontal ? current.rect.height : current.rect.width) / 2;
    const start = Math.min(...rects.map((rect) => (horizontal ? rect.top : rect.left)));
    const end = Math.max(
      ...rects.map((rect) => (horizontal ? rect.top + rect.height : rect.left + rect.width)),
    );
    const across = horizontal ? point.y : point.x;
    return across < start - slack || across > end + slack;
  }

  /** Moves the copy by `offset`; `at`, the pointer, lets a transfer take the row elsewhere. */
  function move(offset: Point, at?: Point) {
    const current = drag.peek();
    if (!current) return;
    delta.set(offset);
    if (at) {
      carriedAt = at;
      retarget(current);
    }
    updateOver(current);
  }

  /** Ends the drag; `commit` drops the row where it hovers, otherwise it goes back. */
  function finish(commit: boolean) {
    const current = drag.peek();
    if (!current) return;
    retarget(current);
    const { target, free } = outside.peek();
    const transferred = commit && target !== null ? target : null;
    const over = commit && !free ? overId.peek() : null;
    const transform = copyTransform(current, delta.peek(), free);
    accessibility.announce(
      commit && (transferred !== null || !free)
        ? accessibility.announcements.end(current.id, over)
        : accessibility.announcements.cancel(current.id),
    );
    // The copy stays while it settles; it leaves the drag first so the rows stop making room.
    dropping.set({ id: current.id, rect: current.rect, transform, kind: current.kind });
    drag.set(null);
    overId.set(null);
    delta.set({ x: 0, y: 0 });
    outside.set({ target: null, free: false });
    carriedAt = null;
    stopScrolling();
    if (current.kind !== "keyboard" && props.transfer) {
      document.removeEventListener("scroll", retargetOnScroll, { capture: true });
      props.transfer.track(null);
    }
    if (transferred !== null && props.transfer) {
      const transfer = props.transfer;
      void (async () => transfer.drop(current.id, transferred))().catch(() => {});
      // The row's new place renders with the drop; the copy settles there once it has.
      requestAnimationFrame(() =>
        settle(current, transform, transfer.landing(current.id, transferred)),
      );
      return;
    }
    if (over && over !== current.id) {
      const ids = untrack(ordered);
      const oldIndex = ids.indexOf(current.id);
      const newIndex = ids.indexOf(over);
      if (oldIndex !== -1 && newIndex !== -1) {
        const order = arrayMove(ids, oldIndex, newIndex);
        pending.update((value) => ({ order, count: (value?.count ?? 0) + 1 }));
        // Once nothing is pending the confirmed order shows; a failed reorder puts the row back.
        void (async () => props.onReorder(current.id, newIndex))()
          .catch(() => {})
          .finally(() =>
            pending.update((value) =>
              value && value.count > 1 ? { ...value, count: value.count - 1 } : null,
            ),
          );
      }
    }
    settle(current, transform, items.get(current.id) ?? null);
  }

  /** Moves the floating copy from where it was let go into `row`, the row's place, then removes
   * it; without a place the copy fades where it was let go. */
  function settle(current: Drag, transform: Point, row: Element | null) {
    const node = overlay;
    const done = () => {
      if (untrack(dropping)?.id === current.id) dropping.set(null);
    };
    if (!node || typeof node.animate !== "function") return done();
    if (!(row instanceof HTMLElement)) {
      const fade = node.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: DROP_DURATION,
        easing: "ease",
        fill: "forwards",
      });
      fade.onfinish = () => setTimeout(done);
      return;
    }
    // From where the copy is drawn now, a keyboard move's transition perhaps still running, to
    // the row's place, which the drop has just laid out.
    const initial = parseTransform(getComputedStyle(node).transform) ?? transform;
    const target = boxOf(row);
    // The copy is measured by its row, as dnd-kit measures an overlay by its only child: a row
    // that sets its own margins lands offset by them, and the copy glides that last distance.
    const measured = node.children.length === 1 ? (node.children[0] as Element) : node;
    const overlayBox = boxOf(measured);
    const final = {
      x: initial.x - (overlayBox.left - target.left),
      y: initial.y - (overlayBox.top - target.top),
    };
    const from = transformString(initial);
    const to = transformString(final);
    if (from === to) return done();
    const opacity = row.style.getPropertyValue("opacity");
    row.style.setProperty("opacity", "0");
    const animation = node.animate([{ transform: from }, { transform: to }], {
      duration: DROP_DURATION,
      easing: "ease",
      fill: "forwards",
    });
    animation.onfinish = () => {
      if (opacity) row.style.setProperty("opacity", opacity);
      else row.style.removeProperty("opacity");
      // The settled copy leaves with the next task, as a rendered list removes it.
      setTimeout(done);
    };
  }

  // Scrolling the list's ancestors while a pointer drag nears their edges.
  let scrollTimer: number | undefined;
  let pointer: Point | null = null;
  function stopScrolling() {
    window.clearInterval(scrollTimer);
    scrollTimer = undefined;
    pointer = null;
  }
  function autoScroll(point: Point) {
    pointer = point;
    if (scrollTimer !== undefined) return;
    scrollTimer = window.setInterval(() => {
      const current = drag.peek();
      if (!current || !pointer) return stopScrolling();
      const carried = outside.peek().free;
      const scrollers = [
        ...current.scrollers.map(({ element }) => element),
        ...(carried && props.transfer ? props.transfer.scrollers() : []),
      ];
      for (const element of scrollers) {
        const rect = element.getBoundingClientRect();
        // A row carried off its list scrolls only the container it is over.
        if (
          carried &&
          (pointer.x < rect.left ||
            pointer.x > rect.right ||
            pointer.y < rect.top ||
            pointer.y > rect.bottom)
        )
          continue;
        const band = { x: rect.width * SCROLL_THRESHOLD, y: rect.height * SCROLL_THRESHOLD };
        let x = 0;
        let y = 0;
        if (pointer.y <= rect.top + band.y && element.scrollTop > 0)
          y = -SCROLL_ACCELERATION * Math.abs((rect.top + band.y - pointer.y) / band.y);
        else if (
          pointer.y >= rect.bottom - band.y &&
          element.scrollTop + element.clientHeight < element.scrollHeight
        )
          y = SCROLL_ACCELERATION * Math.abs((rect.bottom - band.y - pointer.y) / band.y);
        if (pointer.x <= rect.left + band.x && element.scrollLeft > 0)
          x = -SCROLL_ACCELERATION * Math.abs((rect.left + band.x - pointer.x) / band.x);
        else if (
          pointer.x >= rect.right - band.x &&
          element.scrollLeft + element.clientWidth < element.scrollWidth
        )
          x = SCROLL_ACCELERATION * Math.abs((rect.right - band.x - pointer.x) / band.x);
        if (x || y) {
          element.scrollBy(x, y);
          retarget(current);
          updateOver(current);
          break;
        }
      }
    }, SCROLL_INTERVAL_MS);
  }

  /** A mouse or pen press that becomes a drag once it moves far enough. */
  function pointerDown(id: string, event: PointerEvent) {
    if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0) return;
    if (sensor || event.defaultPrevented || (event as { stoaDrag?: boolean }).stoaDrag) return;
    (event as { stoaDrag?: boolean }).stoaDrag = true;
    const doc = (event.target as Node).ownerDocument ?? document;
    const win = doc.defaultView ?? window;
    const origin = { x: event.clientX, y: event.clientY };
    let activated = false;
    const stopClick = (click: Event) => click.stopPropagation();
    const clearSelection = () => doc.getSelection()?.removeAllRanges();
    const preventDefault = (other: Event) => other.preventDefault();
    const keydown = (key: KeyboardEvent) => {
      if (key.code === "Escape") cancel();
    };
    const pointerMove = (moveEvent: PointerEvent) => {
      const point = { x: moveEvent.clientX, y: moveEvent.clientY };
      const offset = { x: point.x - origin.x, y: point.y - origin.y };
      if (!activated) {
        if (Math.hypot(offset.x, offset.y) <= POINTER_DISTANCE) return;
        // The move that lifts the row already carries it, however far it went.
        begin();
        if (!drag.peek()) return;
      }
      if (moveEvent.cancelable) moveEvent.preventDefault();
      move(offset, point);
      autoScroll(point);
    };
    const pointerUp = (upEvent: PointerEvent) => {
      detach();
      if (!activated) return;
      const point = { x: upEvent.clientX, y: upEvent.clientY };
      move({ x: point.x - origin.x, y: point.y - origin.y }, point);
      finish(true);
    };
    function begin() {
      activated = true;
      doc.addEventListener("click", stopClick, { capture: true });
      clearSelection();
      doc.addEventListener("selectionchange", clearSelection);
      if (!start(id, "pointer", origin)) cancel();
    }
    function cancel() {
      detach();
      if (activated) finish(false);
    }
    function detach() {
      sensor = null;
      doc.removeEventListener("pointermove", pointerMove);
      doc.removeEventListener("pointerup", pointerUp);
      doc.removeEventListener("pointercancel", cancel);
      win.removeEventListener("resize", cancel);
      win.removeEventListener("dragstart", preventDefault);
      win.removeEventListener("visibilitychange", cancel);
      win.removeEventListener("contextmenu", preventDefault);
      // A release fires its click after pointerup; the drag keeps it from the row.
      setTimeout(() => {
        doc.removeEventListener("keydown", keydown);
        doc.removeEventListener("click", stopClick, { capture: true });
        doc.removeEventListener("selectionchange", clearSelection);
      }, 50);
    }
    doc.addEventListener("pointermove", pointerMove, { passive: false });
    doc.addEventListener("pointerup", pointerUp);
    doc.addEventListener("pointercancel", cancel);
    win.addEventListener("resize", cancel);
    win.addEventListener("dragstart", preventDefault);
    win.addEventListener("visibilitychange", cancel);
    win.addEventListener("contextmenu", preventDefault);
    doc.addEventListener("keydown", keydown);
    sensor = { cancel };
  }

  /** A long press on a touch screen; see SortableTouchSensor. */
  function touchStart(id: string, event: TouchEvent) {
    if (event.touches.length > 1 || sensor || event.defaultPrevented) return;
    if ((event as { stoaDrag?: boolean }).stoaDrag) return;
    (event as { stoaDrag?: boolean }).stoaDrag = true;
    let origin: Point = { x: 0, y: 0 };
    const touch = new SortableTouchSensor({
      event,
      active: id,
      onStart: (point) => {
        origin = point;
        if (!start(id, "touch", point)) touch.dispose();
      },
      onMove: (point) => {
        move({ x: point.x - origin.x, y: point.y - origin.y }, point);
        autoScroll(point);
      },
      onEnd: () => {
        sensor = null;
        finish(true);
      },
      onCancel: () => {
        sensor = null;
        finish(false);
      },
      onAbort: () => {
        sensor = null;
      },
    });
    sensor = { cancel: () => touch.dispose() };
  }

  /** Space or Enter picks the row up; the arrows move it, Space, Enter or Tab drop it. */
  function keyDown(id: string, event: KeyboardEvent) {
    if (!startCodes.includes(event.code) || sensor || event.defaultPrevented) return;
    const activator = activators.get(id);
    if (activator && event.target !== activator) return;
    event.preventDefault();
    const doc = (event.target as Node).ownerDocument ?? document;
    const win = doc.defaultView ?? window;
    const cancel = (other?: Event) => {
      other?.preventDefault();
      detach();
      finish(false);
    };
    const keydown = (key: KeyboardEvent) => {
      if (endCodes.includes(key.code)) {
        key.preventDefault();
        detach();
        finish(true);
        return;
      }
      if (key.code === "Escape") return cancel(key);
      if (!arrowCodes.includes(key.code)) return;
      key.preventDefault();
      const current = drag.peek();
      if (!current) return;
      const offset = restrict(delta.peek());
      const from = { left: current.rect.left + offset.x, top: current.rect.top + offset.y };
      const ids = untrack(ordered);
      const rects = rectsInOrder(current);
      let best: Box | null = null;
      let distance = Number.POSITIVE_INFINITY;
      rects.forEach((rect, index) => {
        if (ids[index] === undefined) return;
        const ahead =
          key.code === "ArrowDown"
            ? from.top < rect.top
            : key.code === "ArrowUp"
              ? from.top > rect.top
              : key.code === "ArrowRight"
                ? from.left < rect.left
                : from.left > rect.left;
        if (!ahead) return;
        const next = Math.hypot(rect.left - from.left, rect.top - from.top);
        if (next < distance) {
          distance = next;
          best = rect;
        }
      });
      const target = best as Box | null;
      if (!target) return;
      move({ x: target.left - current.rect.left, y: target.top - current.rect.top });
    };
    function detach() {
      sensor = null;
      doc.removeEventListener("keydown", keydown);
      win.removeEventListener("resize", cancel);
      win.removeEventListener("visibilitychange", cancel);
    }
    win.addEventListener("resize", cancel);
    win.addEventListener("visibilitychange", cancel);
    // The key that picked the row up must not drop it again.
    setTimeout(() => {
      if (sensor === handle) doc.addEventListener("keydown", keydown);
    });
    const handle = { cancel: () => cancel() };
    sensor = handle;
    items.get(id)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (!start(id, "keyboard", { x: 0, y: 0 })) {
      detach();
    }
  }

  onCleanup(() => {
    sensor?.cancel();
    stopScrolling();
  });

  // iOS lets a handler cancel `touchmove` only while a non-passive listener is on the window.
  const noop = () => {};
  window.addEventListener("touchmove", noop, { passive: false });
  onCleanup(() => window.removeEventListener("touchmove", noop));

  const activatorFor = (id: string): SortableActivator => ({
    ref: (element) => {
      activators.set(id, element);
      onCleanup(() => {
        if (activators.get(id) === element) activators.delete(id);
      });
    },
    props: {
      role: "button",
      tabIndex: 0,
      "aria-disabled": "false",
      "aria-pressed": () => (drag()?.id === id ? "true" : undefined),
      "aria-roledescription": "sortable",
      "aria-describedby": accessibility.describedById,
      onPointerDown: (event: PointerEvent) => pointerDown(id, event),
      onTouchStart: (event: TouchEvent) => touchStart(id, event),
      onKeyDown: (event: KeyboardEvent) => keyDown(id, event),
    },
  });

  const overlayId = computed(() => drag()?.id ?? dropping()?.id ?? null);
  const overlayView = (
    <Show when={overlayId}>
      {(id) => {
        const box = untrack(() => drag()?.rect ?? dropping()?.rect) as Box;
        const kind = untrack(() => drag()?.kind ?? dropping()?.kind);
        const activeId = untrack(id);
        return (
          <div
            ref={(element) => {
              overlay = element;
              onCleanup(() => {
                if (overlay === element) overlay = undefined;
              });
            }}
            style={() => ({
              position: "fixed",
              "touch-action": "none",
              width: `${box.width}px`,
              height: `${box.height}px`,
              top: `${box.top}px`,
              left: `${box.left}px`,
              transform: transformString(
                drag()
                  ? copyTransform(drag() as Drag, delta(), outside().free)
                  : (untrack(dropping)?.transform ?? { x: 0, y: 0 }),
              ),
              transition: kind === "keyboard" ? KEYBOARD_TRANSITION : undefined,
              "z-index": "999",
            })}
          >
            <div
              class={() =>
                `${props.itemClassName?.(activeId) ?? ""} pointer-events-none shadow-layer-drag`
              }
              aria-hidden="true"
              inert
            >
              {props.children(activeId, overlayActivator)}
            </div>
          </div>
        );
      }}
    </Show>
  );

  return (
    <>
      <For each={ordered} keyBy={(id) => id}>
        {(itemId) => {
          const id = untrack(itemId);
          const dragging = () => drag()?.id === id;
          const style = () => {
            const current = drag();
            if (!current || current.id === id)
              return { transform: undefined, transition: undefined };
            const ids = ordered();
            const activeIndex = ids.indexOf(current.id);
            const overIndex = ids.indexOf(overId() ?? "");
            if (activeIndex === -1 || overIndex === -1)
              return { transform: undefined, transition: undefined };
            const shift = displacement(
              rectsInOrder(current),
              activeIndex,
              overIndex,
              ids.indexOf(id),
              horizontal,
            );
            return { transform: transformString(shift), transition: SORT_TRANSITION };
          };
          return (
            <div
              ref={(element) => {
                items.set(id, element);
                onCleanup(() => {
                  if (items.get(id) === element) items.delete(id);
                  if (untrack(drag)?.id === id) sensor?.cancel();
                });
              }}
              class={() =>
                `${props.itemClassName?.(id) ?? ""} sortable-item relative${
                  drag() !== null ? " will-change-transform" : ""
                }${dragging() ? " sortable-dragging opacity-0" : ""}`
              }
              data-sortable-id={id}
              style={style}
            >
              {props.children(id, activatorFor(id))}
            </div>
          );
        }}
      </For>
      {/* A transformed Drawer changes the containing block of fixed overlays. */}
      {props.portalOverlay ? <Portal>{overlayView}</Portal> : overlayView}
      {accessibility.nodes}
    </>
  );
}
