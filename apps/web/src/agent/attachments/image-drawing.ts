import type { CropBounds, Point } from "./image-crop";
export type Tool = "arrow" | "box" | "pen";

export type Mark = { tool: Tool; color: string; points: Point[]; width: number; box?: MarkBox };

function path(mark: Mark) {
  const line = new Path2D();
  const { points, width, tool } = mark;
  const start = points[0],
    end = points.at(-1);
  if (!start || !end) throw new Error("Missing drawing points");
  const dx = end.x - start.x,
    dy = end.y - start.y;
  if (tool === "box") {
    line.moveTo(start.x, start.y);
    for (const p of points) line.lineTo(p.x, p.y);
    line.closePath();
  } else {
    line.moveTo(start.x, start.y);
    if (tool === "pen") for (const p of points) line.lineTo(p.x, p.y);
    else {
      line.lineTo(end.x, end.y);
      const angle = Math.atan2(dy, dx);
      const head = Math.min(width * 5, Math.hypot(dx, dy) * 0.45);
      for (const a of [angle - 0.52, angle + 0.52]) {
        line.moveTo(end.x, end.y);
        line.lineTo(end.x - head * Math.cos(a), end.y - head * Math.sin(a));
      }
    }
  }
  return line;
}

export function stroke(ctx: CanvasRenderingContext2D, mark: Mark) {
  ctx.lineWidth = mark.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = mark.color;
  ctx.stroke(path(mark));
}

function bounds(mark: Mark) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const { x, y } of mark.points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { left, top, right, bottom };
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

// Keep the original axes even for asymmetric strokes. Recomputing screen bounds
// on each turn would move the pivot and make the selection grow and shrink.
interface MarkBox {
  center: Point;
  angle: number;
  halfWidth: number;
  halfHeight: number;
}

function markBox(mark: Mark): MarkBox {
  if (mark.box) return mark.box;
  const b = bounds(mark);
  return {
    center: { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 },
    halfWidth: (b.right - b.left) / 2,
    halfHeight: (b.bottom - b.top) / 2,
    angle: 0,
  };
}

export function selectionBox(mark: Mark, unit: number) {
  const box = markBox(mark);
  const padding = 10 * unit + mark.width / 2;
  return { ...box, halfWidth: box.halfWidth + padding, halfHeight: box.halfHeight + padding };
}

function localPoint(box: MarkBox, point: Point) {
  const dx = point.x - box.center.x,
    dy = point.y - box.center.y;
  const cos = Math.cos(box.angle),
    sin = Math.sin(box.angle);
  return { x: dx * cos + dy * sin, y: dy * cos - dx * sin };
}

// All geometry changes are similarity transforms. The line width stays in image pixels.
export function mapMark(mark: Mark, map: (point: Point) => Point, rotation = 0, scale = 1): Mark {
  const box = markBox(mark);
  return {
    ...mark,
    points: mark.points.map(map),
    box: {
      center: map(box.center),
      angle: box.angle + rotation,
      halfWidth: box.halfWidth * scale,
      halfHeight: box.halfHeight * scale,
    },
  };
}

export function turnMark(mark: Mark, angle: number): Mark {
  if (!angle) return mark;
  const { center } = markBox(mark);
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  return mapMark(
    mark,
    (p) => {
      const dx = p.x - center.x,
        dy = p.y - center.y;
      return { x: center.x + cos * dx - sin * dy, y: center.y + sin * dx + cos * dy };
    },
    angle,
  );
}

export function rotationGesture(index: number, before: Mark, start: Point): Transform {
  const { center } = markBox(before);
  const direction = (p: Point) => Math.atan2(p.y - center.y, p.x - center.x);
  const initial = direction(start);
  return {
    index,
    before,
    cursor: "grabbing",
    update: (p) => turnMark(before, direction(p) - initial),
  };
}

export interface Transform {
  index: number;
  before: Mark;
  cursor: string;
  update: (p: Point) => Mark;
}

export function resizeGesture(
  index: number,
  before: Mark,
  start: Point,
  unit: number,
  frame: CropBounds,
  sx: number,
  sy: number,
): Transform {
  const box = markBox(before);
  const cos = Math.cos(box.angle),
    sin = Math.sin(box.angle);
  const vx = 2 * (sx * box.halfWidth * cos - sy * box.halfHeight * sin);
  const vy = 2 * (sx * box.halfWidth * sin + sy * box.halfHeight * cos);
  const anchor = { x: box.center.x - vx / 2, y: box.center.y - vy / 2 };
  const length = Math.hypot(vx, vy);
  // A rotated corner need not be an extremum on either screen axis. Limit
  // growth by the actual stroke on both sides of the fixed opposite corner.
  const b = bounds(before);
  const limit = (distance: number, available: number) =>
    distance > 0 ? available / distance : Infinity;
  const maxScale = Math.max(
    1,
    Math.min(
      limit(anchor.x - b.left, anchor.x - frame.left),
      limit(b.right - anchor.x, frame.right - anchor.x),
      limit(anchor.y - b.top, anchor.y - frame.top),
      limit(b.bottom - anchor.y, frame.bottom - anchor.y),
    ),
  );
  return {
    index,
    before,
    cursor: resizeCursor(box.angle, sx, sy),
    update(p) {
      if (!length) return before;
      const delta = ((p.x - start.x) * vx + (p.y - start.y) * vy) / (length * length);
      const scale = clamp(1 + delta, Math.min(1, (4 * unit) / length), maxScale);
      if (scale === 1) return before;
      return mapMark(
        before,
        (q) => ({ x: anchor.x + (q.x - anchor.x) * scale, y: anchor.y + (q.y - anchor.y) * scale }),
        0,
        scale,
      );
    },
  };
}

export function resizeCursor(angle: number, sx: number, sy: number) {
  const step = Math.round(angle / (Math.PI / 4)) + (sx === sy ? 1 : -1);
  switch (((step % 4) + 4) % 4) {
    case 0:
      return "ew-resize";
    case 1:
      return "nwse-resize";
    case 2:
      return "ns-resize";
    default:
      return "nesw-resize";
  }
}

export function selectDrawing(
  ctx: CanvasRenderingContext2D,
  marks: Mark[],
  selected: number,
  frame: CropBounds,
  start: Point,
  unit: number,
  touch: boolean,
): Transform | null {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  let index = marks.findLastIndex((mark) => {
    ctx.lineWidth = mark.width + unit * (touch ? 20 : 10);
    return ctx.isPointInStroke(path(mark), start.x, start.y);
  });
  ctx.restore();
  const current = marks[selected];
  if (index < 0 && current) {
    const box = selectionBox(current, unit);
    const p = localPoint(box, start);
    if (Math.abs(p.x) <= box.halfWidth && Math.abs(p.y) <= box.halfHeight) index = selected;
  }
  // Prefer a stroke over the empty interior of an overlapping rectangle.
  if (index < 0)
    index = marks.findLastIndex(
      (mark) => mark.tool === "box" && ctx.isPointInPath(path(mark), start.x, start.y),
    );
  const before = marks[index];
  if (!before) return null;
  const b = bounds(before);
  return {
    index,
    before,
    cursor: "move",
    update(p) {
      const dx = clamp(
        p.x - start.x,
        Math.min(0, frame.left - b.left),
        Math.max(0, frame.right - b.right),
      );
      const dy = clamp(
        p.y - start.y,
        Math.min(0, frame.top - b.top),
        Math.max(0, frame.bottom - b.bottom),
      );
      if (!dx && !dy) return before;
      return mapMark(before, (q) => ({ x: q.x + dx, y: q.y + dy }));
    },
  };
}
