/**
 * Zoom and pan for a picture shown in a box: the box's size, the picture fitted in it, and how far
 * the reader has zoomed and moved it, driven by the wheel, one or two pointers and buttons.
 */
import {
  FITTED,
  type FitBounds,
  fitSize,
  hitsMedia,
  type MediaFrame,
  type MediaTransform,
  type Point,
  panBy,
  type ScaleRange,
  type Size,
  zoomAround,
} from "@stoa/agent-core/media-transform";
import { type Accessor, computed, effect, onCleanup, signal, untrack } from "@stoa/view";

export interface MediaGestureOptions {
  /** The picture's own size. */
  size: Accessor<Size>;
  fit?: FitBounds;
  limits: ScaleRange;
  /** Whether the wheel zooms by itself, or only with ⌘ or Ctrl held (leaving it to scroll). */
  wheel: "always" | "modifier";
  /** A finger or pen touched the box. */
  onTouch(): void;
  /** A click (not the end of a drag) landed beside the picture. */
  onOutside?: () => void;
}

export interface MediaGestures {
  /** The picture's size fitted in the box, once the box has a size. */
  fitted: Accessor<Size | null>;
  /** Where the picture is and how large, at most once a frame. */
  transform: Accessor<MediaTransform>;
  /** Whether a pointer is moving the picture. */
  dragging: Accessor<boolean>;
  /** Zooms by `factor` about a point of the box, its middle unless given. */
  zoomBy(factor: number, at?: Point): void;
  /** Puts the picture back as fitted. */
  refit(): void;
}

/** One pointer moving the picture from where it was, or two zooming it about their middle. */
type Hold =
  | { kind: "pan"; pointer: number; start: Point; from: MediaTransform }
  | { kind: "pinch"; middle: Point; spread: number };

function holdOf(points: ReadonlyMap<number, Point>, at: MediaTransform): Hold | null {
  const [first, second] = points.entries();
  if (!first) return null;
  const [pointer, start] = first;
  if (!second) return { kind: "pan", pointer, start, from: at };
  const other = second[1];
  return {
    kind: "pinch",
    middle: { x: (start.x + other.x) / 2, y: (start.y + other.y) / 2 },
    spread: Math.hypot(other.x - start.x, other.y - start.y),
  };
}

/** Moves of a held pointer shorter than this stay a click. */
const CLICK_SLOP = 3;

/** Follows `box`, whose child is the picture, for as long as the current scope lives. */
export function attachMediaGestures(box: HTMLElement, options: MediaGestureOptions): MediaGestures {
  const viewport = signal<Size | null>(null, {
    equals: (a, b) => a?.width === b?.width && a?.height === b?.height,
  });
  const fitted = computed(() => {
    const room = viewport();
    return room ? fitSize(options.size(), room, options.fit) : null;
  });
  const shown = signal<MediaTransform>(FITTED);
  const dragging = signal(false);
  let at = FITTED;
  let frame: number | null = null;

  const geometry = (): MediaFrame | null => {
    const room = viewport.peek();
    const media = untrack(fitted);
    return room && media ? { box: room, media, limits: options.limits } : null;
  };
  const place = (next: MediaTransform) => {
    if (next.x === at.x && next.y === at.y && next.scale === at.scale) return;
    at = next;
    frame ??= requestAnimationFrame(() => {
      frame = null;
      shown.set(at);
    });
  };
  const refit = () => place(FITTED);
  const zoomBy = (factor: number, point?: Point) => {
    const space = geometry();
    if (!space) return;
    const middle = { x: space.box.width / 2, y: space.box.height / 2 };
    place(zoomAround(space, at, at.scale * factor, point ?? middle));
  };
  const local = (x: number, y: number): Point => {
    const { left, top } = box.getBoundingClientRect();
    return { x: x - left, y: y - top };
  };

  const sizes = new ResizeObserver(([entry]) => {
    const { width, height } = entry?.contentRect ?? { width: 0, height: 0 };
    if (width > 0 && height > 0) viewport.set({ width, height });
  });
  sizes.observe(box);
  onCleanup(() => {
    sizes.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  });
  // A new picture size or box size starts again from the fitted picture.
  effect(() => {
    const { width, height } = options.size();
    viewport();
    void width;
    void height;
    untrack(refit);
  });

  const points = new Map<number, Point>();
  let hold: Hold | null = null;
  let dragged = false;
  const listeners = new AbortController();
  onCleanup(() => listeners.abort());
  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    passive = true,
  ) => box.addEventListener(type, listener, { signal: listeners.signal, passive });

  on(
    "wheel",
    (event) => {
      if (options.wheel === "modifier" && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = Math.min(1.25, Math.max(0.8, Math.exp(-event.deltaY / 100)));
      zoomBy(factor, local(event.clientX, event.clientY));
    },
    false,
  );
  on("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.pointerType !== "mouse") options.onTouch();
    if (points.size === 0) dragged = false;
    box.setPointerCapture(event.pointerId);
    points.set(event.pointerId, local(event.clientX, event.clientY));
    hold = holdOf(points, at);
    dragging.set(points.size > 1 || at.scale > 1);
  });
  on("pointermove", (event) => {
    const space = geometry();
    const current = hold;
    if (!space || !current || !points.has(event.pointerId)) return;
    const point = local(event.clientX, event.clientY);
    points.set(event.pointerId, point);
    if (current.kind === "pinch") {
      const next = holdOf(points, at);
      if (next?.kind !== "pinch") return;
      dragged = true;
      const moved = panBy(space, at, {
        x: next.middle.x - current.middle.x,
        y: next.middle.y - current.middle.y,
      });
      const ratio = current.spread > 0 ? next.spread / current.spread : 1;
      hold = next;
      place(zoomAround(space, moved, moved.scale * ratio, next.middle));
      return;
    }
    if (current.pointer !== event.pointerId) return;
    const delta = { x: point.x - current.start.x, y: point.y - current.start.y };
    if (Math.hypot(delta.x, delta.y) > CLICK_SLOP) dragged = true;
    place(panBy(space, current.from, delta));
  });
  const lift = (event: PointerEvent) => {
    if (!points.delete(event.pointerId)) return;
    if (box.hasPointerCapture(event.pointerId)) box.releasePointerCapture(event.pointerId);
    hold = holdOf(points, at);
    dragging.set(points.size > 1 || (points.size === 1 && at.scale > 1));
  };
  on("pointerup", lift);
  on("pointercancel", lift);
  on("lostpointercapture", lift);
  on("click", (event) => {
    if (dragged) {
      dragged = false;
      return;
    }
    const space = geometry();
    if (!options.onOutside || !space) return;
    const point = local(event.clientX, event.clientY);
    if (!hitsMedia(space, point, at)) options.onOutside();
  });

  return { fitted, transform: shown, dragging, zoomBy, refit };
}
