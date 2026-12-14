/** Half-open bounds in original image pixels, even while the editor shows a cropped preview. */
export interface CropBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type Point = { x: number; y: number };

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function edge(value: number, low: number, high: number, reach: number) {
  const a = Math.abs(value - low);
  const b = Math.abs(value - high);
  if (Math.min(a, b) > reach) return 0;
  return a < b ? -1 : 1;
}

/** Fit a preset to the selection, centering any dimension whose edge isn't anchored. */
export function fitCrop(box: CropBounds, ratio: number, horizontal = 0, vertical = 0): CropBounds {
  const w = box.right - box.left,
    h = box.bottom - box.top;
  const width = clamp(h * ratio, 1, w),
    height = clamp(w / ratio, 1, h);
  const left = box.left + Math.round(((w - width) * (1 - horizontal)) / 2);
  const top = box.top + Math.round(((h - height) * (1 - vertical)) / 2);
  return { left, top, right: left + width, bottom: top + height };
}

/** Pick an edge once at pointer down. Keep the grab offset on touch and clamp to the image. */
export function cropGesture(
  frame: CropBounds,
  selected: CropBounds | null,
  start: Point,
  reach: number,
  ratio: number | null,
) {
  const box = selected ?? frame;
  const { left, top, right, bottom } = box;
  const horizontal = edge(start.x, left, right, reach);
  const vertical = edge(start.y, top, bottom, reach);
  const near =
    start.x >= left - reach &&
    start.x <= right + reach &&
    start.y >= top - reach &&
    start.y <= bottom + reach;
  if (near && (horizontal || vertical)) {
    const cursor =
      horizontal && vertical
        ? horizontal === vertical
          ? "nwse-resize"
          : "nesw-resize"
        : horizontal
          ? "ew-resize"
          : "ns-resize";
    return {
      cursor,
      update(p: Point) {
        const dx = p.x - start.x,
          dy = p.y - start.y;
        const next = {
          left: horizontal < 0 ? clamp(left + dx, 0, right - 1) : left,
          top: vertical < 0 ? clamp(top + dy, 0, bottom - 1) : top,
          right: horizontal > 0 ? clamp(right + dx, left + 1, frame.right) : right,
          bottom: vertical > 0 ? clamp(bottom + dy, top + 1, frame.bottom) : bottom,
        };
        if (!ratio) return next;
        // An edge dragged alone grows the perpendicular dimension about its center.
        if (!vertical) {
          const room = Math.min(top, frame.bottom - bottom);
          next.top -= room;
          next.bottom += room;
        }
        if (!horizontal) {
          const room = Math.min(left, frame.right - right);
          next.left -= room;
          next.right += room;
        }
        return fitCrop(next, ratio, horizontal, vertical);
      },
    };
  }
  if (near && selected) {
    return {
      cursor: "move",
      update(p: Point) {
        const dx = clamp(p.x - start.x, -left, frame.right - right);
        const dy = clamp(p.y - start.y, -top, frame.bottom - bottom);
        return { left: left + dx, top: top + dy, right: right + dx, bottom: bottom + dy };
      },
    };
  }
  return {
    cursor: "crosshair",
    update(p: Point) {
      const x = clamp(Math.min(start.x, p.x), 0, frame.right - 1);
      const y = clamp(Math.min(start.y, p.y), 0, frame.bottom - 1);
      const next = {
        left: x,
        top: y,
        right: clamp(Math.max(start.x, p.x), x + 1, frame.right),
        bottom: clamp(Math.max(start.y, p.y), y + 1, frame.bottom),
      };
      return ratio
        ? fitCrop(next, ratio, Math.sign(p.x - start.x), Math.sign(p.y - start.y))
        : next;
    },
  };
}

/** The guides belong to the preview only. Draw them at a consistent size on the screen. */
export function drawCrop(ctx: CanvasRenderingContext2D, box: CropBounds, unit: number) {
  const { left, top, right, bottom } = box;
  const w = right - left,
    h = bottom - top;
  ctx.save();
  ctx.fillStyle = "rgba(0,0,0,.62)";
  ctx.beginPath();
  ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.rect(left, top, w, h);
  ctx.fill("evenodd");
  ctx.lineWidth = unit * 2;
  ctx.strokeStyle = "rgba(0,0,0,.24)";
  ctx.beginPath();
  for (const fraction of [1 / 3, 2 / 3]) {
    ctx.moveTo(left + w * fraction, top);
    ctx.lineTo(left + w * fraction, bottom);
    ctx.moveTo(left, top + h * fraction);
    ctx.lineTo(right, top + h * fraction);
  }
  ctx.stroke();
  ctx.lineWidth = unit;
  ctx.strokeStyle = "rgba(255,255,255,.68)";
  ctx.stroke();
  ctx.strokeStyle = "black";
  ctx.lineWidth = unit * 3;
  ctx.strokeRect(left, top, w, h);
  ctx.strokeStyle = "white";
  ctx.lineWidth = unit * 2;
  ctx.strokeRect(left, top, w, h);
  ctx.fillStyle = "white";
  ctx.strokeStyle = "black";
  ctx.lineWidth = unit;
  for (const x of [left, left + w / 2, right]) {
    for (const y of [top, top + h / 2, bottom]) {
      if (x !== left && x !== right && y !== top && y !== bottom) continue;
      ctx.beginPath();
      ctx.arc(x, y, 5 * unit, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}
