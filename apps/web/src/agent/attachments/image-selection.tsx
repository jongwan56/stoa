import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, computed } from "@stoa/view";
import { coarsePointer } from "@/touch-input";
import { IconButton } from "@/ui/icon-button";
import { RotateCw, Trash2 } from "@/ui/icons";
import type { CropBounds } from "./image-crop";
import { type Mark, resizeCursor, selectionBox } from "./image-drawing";

export function selectionLayout(
  canvas: HTMLCanvasElement,
  mark: Mark,
  visible: CropBounds,
  unit: number,
) {
  const stage = canvas.parentElement;
  if (!stage) throw new Error("No image stage");
  const { center, halfWidth, halfHeight, angle } = selectionBox(mark, unit);
  return {
    x: canvas.offsetLeft + (center.x - visible.left) / unit,
    y: canvas.offsetTop + (center.y - visible.top) / unit,
    width: (halfWidth * 2) / unit,
    height: (halfHeight * 2) / unit,
    angle,
    stageWidth: stage.clientWidth,
    stageHeight: stage.clientHeight,
  };
}

type Layout = ReturnType<typeof selectionLayout>;

// Center each action on an edge normal. Prefer the bottom for rotation, but keep
// the handle within reach if the mark is close to the edge of the visible stage.
function locations(b: Layout) {
  const sides = [0, 2, 1, 3].map((side) => {
    const direction = b.angle + (side * Math.PI) / 2;
    const radius = (side % 2 ? b.width : b.height) / 2;
    const x = b.x - Math.sin(direction) * (radius + 40);
    const y = b.y + Math.cos(direction) * (radius + 40);
    return { x, y, radius, direction, space: Math.min(x, y, b.stageWidth - x, b.stageHeight - y) };
  });
  const best = [...sides].sort((a, b) => b.space - a.space);
  const rotation = sides.find((s) => s.space >= 23) ?? best[0];
  if (!rotation) throw new Error("No selection edge");
  const trash =
    sides.find(
      (s) => s !== rotation && s.space >= 23 && Math.hypot(s.x - rotation.x, s.y - rotation.y) > 48,
    ) ?? best.find((s) => s !== rotation);
  if (!trash) throw new Error("No delete position");
  // A near-full-screen selection can leave no room on any side. Fold
  // the stem inside that edge instead of clipping the rotation button.
  const inward = rotation.space < 23;
  return {
    rotation,
    trash,
    stemStart: rotation.radius - (inward ? 40 : 0),
    handle: rotation.radius + (inward ? -40 : 40),
  };
}

// Black and white outlines keep the hardware cursor legible over both light and dark images.
function rotateCursor(angle: number) {
  const degrees = Math.round((angle * 180) / Math.PI / 15) * 15;
  const d = "M5 7 C16 5 25 12 25 24 M18 19 L25 25 L30 16";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><g transform="rotate(${degrees} 16 16)" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="${d}" stroke="white" stroke-width="5"/><path d="${d}" stroke="black" stroke-width="2.5"/></g></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 16 16, grab`;
}

export function ImageSelection(props: {
  layout: Accessor<Layout>;
  busy: Accessor<boolean>;
  resize: (e: PointerEvent, sx: number, sy: number) => void;
  rotate: (e: PointerEvent) => void;
  nudge: (e: KeyboardEvent) => void;
  remove: () => void;
  deleteKey: (e: KeyboardEvent) => void;
}): Child {
  const b = props.layout;
  const actions = computed(() => locations(b()));
  const corners = [
    [1, -1],
    [1, 1],
    [-1, 1],
    [-1, -1],
  ] as const;
  return (
    <div
      class="pointer-events-none absolute inset-0 overflow-hidden"
      role="toolbar"
      aria-label={text("composer.attachments.selectMark")}
      onKeyDown={props.deleteKey}
    >
      <div
        data-testid="drawing-selection"
        class="absolute outline-2 outline-primary"
        style={() => ({
          left: `${b().x}px`,
          top: `${b().y}px`,
          width: `${b().width}px`,
          height: `${b().height}px`,
          transform: `translate(-50%,-50%) rotate(${b().angle}rad)`,
        })}
      >
        {corners.map(([sx, sy], index) => (
          <span
            class="absolute"
            style={{ left: sx > 0 ? "100%" : "0", top: sy > 0 ? "100%" : "0" }}
          >
            {() =>
              coarsePointer() ? null : (
                <span
                  data-testid="drawing-rotation-zone"
                  class="pointer-events-auto absolute size-6 touch-none"
                  style={() => ({
                    left: sx > 0 ? "0" : "-24px",
                    top: sy > 0 ? "0" : "-24px",
                    cursor: rotateCursor(b().angle + (index * Math.PI) / 2),
                  })}
                  onPointerDown={props.rotate}
                />
              )
            }
            <span
              data-testid="drawing-corner"
              class={() =>
                coarsePointer()
                  ? "pointer-events-auto absolute grid size-7 -translate-1/2 touch-none place-items-center"
                  : "pointer-events-auto absolute grid size-4 -translate-1/2 touch-none place-items-center"
              }
              style={() => ({ cursor: resizeCursor(b().angle, sx, sy) })}
              onPointerDown={(e: PointerEvent) => props.resize(e, sx, sy)}
            >
              <span
                class={() =>
                  coarsePointer()
                    ? "size-3.5 rounded-full border-2 border-primary bg-white"
                    : "size-2.5 border-2 border-primary bg-white"
                }
              />
            </span>
          </span>
        ))}
      </div>
      {() =>
        coarsePointer() ? (
          <div
            class="absolute w-0"
            style={() => {
              const r = actions().rotation;
              return {
                left: `${b().x}px`,
                top: `${b().y}px`,
                transform: `rotate(${r.direction}rad)`,
              };
            }}
          >
            <span
              class="absolute -left-px h-10 w-0.5 bg-primary"
              style={() => ({ top: `${actions().stemStart}px` })}
            />
            <IconButton
              label={text("composer.attachments.rotateMark")}
              tooltip={text("composer.attachments.rotateHint")}
              class="pointer-events-auto absolute -left-5 size-10 touch-none rounded-full border-2 border-primary bg-white text-primary hover:bg-white hover:text-primary active:bg-white"
              style={() => ({
                top: `${actions().handle - 20}px`,
                transform: `rotate(${-actions().rotation.direction}rad)`,
              })}
              aria-keyshortcuts="ArrowLeft ArrowRight"
              disabled={props.busy}
              onPointerDown={props.rotate}
              onKeyDown={props.nudge}
            >
              <RotateCw class="size-6" />
            </IconButton>
          </div>
        ) : null
      }
      <IconButton
        tooltip
        type="button"
        class="pointer-events-auto absolute size-10 rounded-full bg-surface text-destructive shadow-layer-popover hover:bg-danger-surface hover:text-destructive"
        style={() => ({
          left: `${Math.max(2, Math.min(actions().trash.x - 20, b().stageWidth - 42))}px`,
          top: `${Math.max(2, Math.min(actions().trash.y - 20, b().stageHeight - 42))}px`,
        })}
        label={text("composer.attachments.deleteMark")}
        aria-keyshortcuts="Delete Backspace"
        disabled={props.busy}
        onClick={props.remove}
      >
        <Trash2 size={18} />
      </IconButton>
    </div>
  );
}
