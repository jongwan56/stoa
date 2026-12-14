import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { type Child, computed, onCleanup, Show, signal, untrack } from "@stoa/view";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import {
  ArrowUpRight,
  Check,
  MousePointer2,
  PenTool,
  RotateCcw,
  RotateCw,
  Square,
  Undo2,
  X,
} from "@/ui/icons";

import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { imageToolbarClass } from "../display/zoomable-viewport";
import { type CropBounds, cropGesture, drawCrop, fitCrop, type Point } from "./image-crop";
import {
  type Mark,
  mapMark,
  resizeGesture,
  rotationGesture,
  selectDrawing,
  stroke,
  type Tool,
  type Transform,
  turnMark,
} from "./image-drawing";
import { ImageSelection, selectionLayout } from "./image-selection";

export type ImageMode = "crop" | "draw";
type Ratio = "free" | "original" | "1:1" | "16:9" | "9:16";
type Geometry = { turns: number; marks: Mark[]; crop: CropBounds | null; ratio: Ratio };
/** Kept only while this preview is open. Each mode works on its own copy until Apply. */
export type ImageEdits = Geometry & { image: HTMLImageElement };
export function ImageMarkup(props: {
  mode: ImageMode;
  initial?: ImageEdits;
  image: HTMLImageElement;
  cancel: () => void;
  apply: (blob: Blob, edits: ImageEdits) => Promise<void>;
}): Child {
  const image = props.initial?.image ?? props.image;
  const cropping = props.mode === "crop";
  const tool = signal<Tool | "select">("pen");
  const colors = [
    ["#ff3838", text("composer.attachments.red")],
    ["#ffcf00", text("composer.attachments.yellow")],
    ["#1683ff", text("composer.attachments.blue")],
  ] as const;
  const color = signal<string>(colors[0][0]);
  const palette = signal(false);
  let marks = props.initial?.marks.slice() ?? [];
  const orientation = signal(props.initial?.turns ?? 0);
  const ratio = signal<Ratio>(props.initial?.ratio ?? "free");
  const ratioMenu = signal(false);
  const markControls = signal<ReturnType<typeof selectionLayout> | null>(null);
  type Edit =
    | { kind: "draw" }
    | { kind: "geometry"; before: Geometry }
    | { kind: "crop"; before: CropBounds | null }
    | { kind: "delete" | "transform"; index: number; before: Mark };
  const history: Edit[] = [];
  const selection = signal(-1);
  const count = signal(0);
  const busy = signal(false);
  const failed = signal(false);
  const frame = computed(() => ({
    left: 0,
    top: 0,
    right: orientation() % 2 ? image.naturalHeight : image.naturalWidth,
    bottom: orientation() % 2 ? image.naturalWidth : image.naturalHeight,
  }));
  const crop = signal<CropBounds | null>(props.initial?.crop ?? null);
  const viewport = () => (cropping ? untrack(frame) : (crop.peek() ?? untrack(frame)));
  const geometry = (): Geometry => ({
    turns: orientation.peek(),
    marks,
    crop: crop.peek(),
    ratio: ratio.peek(),
  });
  function aspect(choice: Ratio) {
    switch (choice) {
      case "free":
        return null;
      case "original":
        return untrack(frame).right / untrack(frame).bottom;
      case "1:1":
        return 1;
      case "16:9":
        return 16 / 9;
      case "9:16":
        return 9 / 16;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.className = "max-h-full max-w-full cursor-crosshair touch-none";
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  type Drag = { id: number } & (
    | { kind: "draw"; mark: Mark }
    | { kind: "transform"; gesture: Transform }
    | { kind: "rotate"; gesture: Transform }
    | {
        kind: "crop";
        start: Point;
        before: CropBounds | null;
        gesture: ReturnType<typeof cropGesture>;
      }
  );
  let active: Drag | undefined;
  function paint(target: CanvasRenderingContext2D, bounds: CropBounds) {
    const { left, top, right, bottom } = bounds;
    const w = right - left,
      h = bottom - top;
    if (target.canvas.width !== w) target.canvas.width = w;
    if (target.canvas.height !== h) target.canvas.height = h;
    target.clearRect(0, 0, w, h);
    target.save();
    target.translate(-left, -top);
    // Always paint from the original bitmap, including after a sequence of quarter-turns.
    target.save();
    const full = untrack(frame);
    const turns = orientation.peek();
    if (turns === 1) target.transform(0, 1, -1, 0, full.right, 0);
    if (turns === 2) target.transform(-1, 0, 0, -1, full.right, full.bottom);
    if (turns === 3) target.transform(0, -1, 1, 0, 0, full.bottom);
    target.drawImage(image, 0, 0);
    target.restore();
    for (const mark of marks) stroke(target, mark);
    if (active?.kind === "draw") stroke(target, active.mark);
    target.restore();
  }
  const unit = () => canvas.width / canvas.getBoundingClientRect().width;
  const draw = () => {
    paint(ctx, viewport());
    const selected = marks[selection.peek()];
    markControls.set(
      tool.peek() === "select" && selected && canvas.clientWidth
        ? selectionLayout(canvas, selected, viewport(), unit())
        : null,
    );
    if (cropping && canvas.clientWidth) drawCrop(ctx, crop.peek() ?? untrack(frame), unit());
  };
  draw();
  const resize = new ResizeObserver(draw);
  resize.observe(canvas);
  onCleanup(() => resize.disconnect());

  function point(e: PointerEvent) {
    const bounds = canvas.getBoundingClientRect();
    const { left, top } = viewport();
    return {
      x: left + ((e.clientX - bounds.left) * canvas.width) / bounds.width,
      y: top + ((e.clientY - bounds.top) * canvas.height) / bounds.height,
    };
  }
  const gesture = (e: PointerEvent) =>
    cropGesture(
      untrack(frame),
      crop.peek(),
      point(e),
      unit() * (e.pointerType === "touch" ? 18 : 9),
      aspect(ratio.peek()),
    );
  const pick = (e: PointerEvent) =>
    selectDrawing(
      ctx,
      marks,
      selection.peek(),
      viewport(),
      point(e),
      unit(),
      e.pointerType === "touch",
    );
  canvas.onpointerdown = (e) => {
    if (active || busy.peek() || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    const selected = tool.peek();
    if (selected === "select") {
      const transform = pick(e);
      selection.set(transform?.index ?? -1);
      canvas.focus({ preventScroll: true });
      if (transform) active = { id: e.pointerId, kind: "transform", gesture: transform };
      draw();
      return;
    }
    const start = point(e);
    active = cropping
      ? { id: e.pointerId, kind: "crop", start, before: crop.peek(), gesture: gesture(e) }
      : {
          id: e.pointerId,
          kind: "draw",
          mark: {
            tool: selected,
            color: color.peek(),
            points: [start],
            width: Math.max(1, 3 * unit()),
          },
        };
  };
  function update(drag: Drag, e: PointerEvent) {
    const p = point(e);
    if (drag.kind === "transform" || drag.kind === "rotate") {
      marks[drag.gesture.index] = drag.gesture.update(p);
    } else if (drag.kind === "crop") {
      const { start, before } = drag;
      if (
        Math.hypot(start.x - p.x, start.y - p.y) < unit() * 2 ||
        (drag.gesture.cursor === "crosshair" &&
          (Math.abs(p.x - start.x) < 1 || Math.abs(p.y - start.y) < 1))
      ) {
        crop.set(before);
        return;
      }
      const next = drag.gesture.update(p);
      crop.set(
        next.left === 0 &&
          next.top === 0 &&
          next.right === untrack(frame).right &&
          next.bottom === untrack(frame).bottom
          ? null
          : next,
      );
    } else if (drag.mark.tool === "pen") drag.mark.points.push(p);
    else if (drag.mark.tool === "box") {
      const start = drag.mark.points[0];
      if (start) drag.mark.points = [start, { x: p.x, y: start.y }, p, { x: start.x, y: p.y }];
    } else drag.mark.points[1] = p;
  }
  canvas.onpointermove = (e) => {
    if (!active && tool.peek() === "select" && e.pointerType === "mouse")
      canvas.style.cursor = pick(e)?.cursor ?? "default";
    if (!active && cropping) canvas.style.cursor = gesture(e).cursor;
    if (active?.id !== e.pointerId) return;
    update(active, e);
    draw();
  };
  canvas.onpointerup = (e) => {
    if (active?.id !== e.pointerId) return;
    update(active, e);
    if (active.kind === "transform" || active.kind === "rotate") {
      const { index, before } = active.gesture;
      if (marks[index] !== before) history.push({ kind: "transform", index, before });
    } else if (active.kind === "crop") {
      if (active.before !== crop.peek()) history.push({ kind: "crop", before: active.before });
    } else {
      const { mark } = active;
      const start = mark.points[0];
      if (
        start &&
        (mark.tool === "pen" || mark.points.some((p) => p.x !== start.x || p.y !== start.y))
      ) {
        marks.push(mark);
        history.push({ kind: "draw" });
      }
    }
    active = undefined;
    canvas.style.cursor = "";
    count.set(history.length);
    draw();
  };
  canvas.onlostpointercapture = (e) => {
    if (active?.id !== e.pointerId) return;
    if (active.kind === "transform" || active.kind === "rotate")
      marks[active.gesture.index] = active.gesture.before;
    if (active.kind === "crop") crop.set(active.before);
    active = undefined;
    canvas.style.cursor = "";
    draw();
  };
  function beginHandle(e: PointerEvent, corner?: { sx: number; sy: number }) {
    const index = selection.peek();
    const before = marks[index];
    if (!before || active || busy.peek() || e.button !== 0) return;
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    active = corner
      ? {
          id: e.pointerId,
          kind: "transform",
          gesture: resizeGesture(index, before, point(e), unit(), viewport(), corner.sx, corner.sy),
        }
      : { id: e.pointerId, kind: "rotate", gesture: rotationGesture(index, before, point(e)) };
    canvas.style.cursor = active.gesture.cursor;
  }
  function nudgeRotation(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      isComposingKey(e) ||
      (e.key !== "ArrowLeft" && e.key !== "ArrowRight")
    )
      return;
    const index = selection.peek();
    const before = marks[index];
    if (!before || active || busy.peek()) return;
    e.preventDefault();
    e.stopPropagation();
    history.push({ kind: "transform", index, before });
    marks[index] = turnMark(before, ((e.key === "ArrowLeft" ? -1 : 1) * Math.PI) / 180);
    count.set(history.length);
    draw();
  }
  function changeOrientation(by: number) {
    history.push({ kind: "geometry", before: geometry() });
    const { right: w, bottom: h } = untrack(frame);
    const area = crop.peek();
    const step = (by + 4) % 4;
    const rotate = (p: Point) => {
      if (step === 1) return { x: h - p.y, y: p.x };
      if (step === 2) return { x: w - p.x, y: h - p.y };
      if (step === 3) return { x: p.y, y: w - p.x };
      return p;
    };
    orientation.set((orientation.peek() + step) % 4);
    if (step % 2) {
      if (ratio.peek() === "16:9") ratio.set("9:16");
      else if (ratio.peek() === "9:16") ratio.set("16:9");
    }
    if (step) marks = marks.map((mark) => mapMark(mark, rotate, (step * Math.PI) / 2));
    if (area) {
      const a = rotate({ x: area.left, y: area.top }),
        b = rotate({ x: area.right, y: area.bottom });
      crop.set({
        left: Math.min(a.x, b.x),
        top: Math.min(a.y, b.y),
        right: Math.max(a.x, b.x),
        bottom: Math.max(a.y, b.y),
      });
    }
    count.set(history.length);
  }
  function rotateImage(by: 1 | -1) {
    if (active || busy.peek()) return;
    changeOrientation(by);
    draw();
  }
  function resetCrop() {
    if (active || busy.peek()) return;
    changeOrientation(-orientation.peek());
    ratio.set("free");
    crop.set(null);
    draw();
  }
  function setAspect(choice: Ratio) {
    ratioMenu.set(false);
    if (active || busy.peek() || ratio.peek() === choice) return;
    history.push({ kind: "geometry", before: geometry() });
    ratio.set(choice);
    const value = aspect(choice);
    if (value !== null) crop.set(fitCrop(crop.peek() ?? untrack(frame), value));
    count.set(history.length);
    draw();
  }
  const choices: Ratio[] = ["free", "original", "1:1", "16:9", "9:16"];
  function ratioLabel(choice: Ratio) {
    if (choice === "free") return text("composer.attachments.freeRatio");
    if (choice === "original") return text("composer.attachments.originalRatio");
    return choice;
  }
  function deleteSelected() {
    const index = selection.peek();
    const before = marks[index];
    if (!before || active || busy.peek()) return;
    history.push({ kind: "delete", index, before });
    marks.splice(index, 1);
    selection.set(-1);
    canvas.style.cursor = "";
    count.set(history.length);
    draw();
  }
  function deleteKey(event: KeyboardEvent) {
    if (
      selection.peek() < 0 ||
      event.defaultPrevented ||
      isComposingKey(event) ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      (event.key !== "Delete" && event.key !== "Backspace")
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) deleteSelected();
  }
  canvas.tabIndex = -1;
  canvas.onkeydown = (e) => {
    deleteKey(e);
    nudgeRotation(e);
  };
  const apply = async () => {
    if (active || busy.peek()) return;
    busy.set(true);
    failed.set(false);
    try {
      // Selection guides are never drawn into the attachment.
      const output = cropping ? document.createElement("canvas") : canvas;
      if (output !== canvas) {
        const context = output.getContext("2d");
        if (!context) throw new Error("Canvas unavailable");
        paint(context, crop.peek() ?? untrack(frame));
      }
      const blob = await new Promise<Blob | null>((resolve) => output.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("Image encoding failed");
      await props.apply(blob, { image, ...geometry() });
    } catch (error) {
      console.error("Image markup failed", error);
      failed.set(true);
    } finally {
      busy.set(false);
    }
  };
  const button =
    "grid size-11 max-[380px]:size-10 max-[348px]:size-9 max-[320px]:size-8 place-items-center rounded-full aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:hover:bg-primary aria-pressed:hover:text-primary-foreground disabled:opacity-40 transition-none";
  return (
    <>
      <div
        class={() =>
          cropping
            ? "relative flex min-h-0 w-full flex-1 items-center justify-center p-3 pb-12"
            : "relative flex min-h-0 w-full flex-1 items-center justify-center p-3"
        }
        ref={(element) => resize.observe(element)}
      >
        {canvas}
        <Show when={markControls}>
          {(layout) => (
            <ImageSelection
              layout={layout}
              busy={busy}
              resize={(e, sx, sy) => beginHandle(e, { sx, sy })}
              rotate={(e) => beginHandle(e)}
              nudge={nudgeRotation}
              remove={deleteSelected}
              deleteKey={deleteKey}
            />
          )}
        </Show>
        {() =>
          cropping ? (
            <span class="pointer-events-none absolute bottom-3 rounded-full bg-surface px-3 py-1 text-caption text-foreground tabular-nums shadow-layer-popover">
              {() => {
                const b = crop() ?? frame();
                return `${b.right - b.left} × ${b.bottom - b.top}`;
              }}
            </span>
          ) : null
        }
      </div>
      {() => (failed() ? <Alert>{text("composer.attachments.markupFailed")}</Alert> : null)}
      <div
        class={imageToolbarClass}
        role="toolbar"
        aria-label={
          cropping ? text("composer.attachments.crop") : text("composer.attachments.markup")
        }
        onKeyDown={deleteKey}
      >
        {cropping ? (
          <>
            <IconButton
              tooltip
              type="button"
              class={button}
              label={text("composer.attachments.rotateLeft")}
              onClick={() => rotateImage(-1)}
              disabled={busy}
            >
              <RotateCcw size={18} />
            </IconButton>
            <IconButton
              tooltip
              type="button"
              class={button}
              label={text("composer.attachments.rotateImage")}
              onClick={() => rotateImage(1)}
              disabled={busy}
            >
              <RotateCw size={18} />
            </IconButton>
            <Popover open={ratioMenu} onOpenChange={ratioMenu.set}>
              <PopoverTrigger>
                {(trigger) => (
                  <Button
                    {...trigger}
                    variant="secondary"
                    type="button"
                    class="h-9 min-w-14 rounded-full px-2 text-meta"
                    aria-label={text("composer.attachments.aspectRatio")}
                  >
                    {() => ratioLabel(ratio())}
                  </Button>
                )}
              </PopoverTrigger>
              <PopoverContent side="top" class="flex w-36 flex-col p-1">
                {choices.map((choice) => (
                  <Button
                    type="button"
                    variant="ghost"
                    class="h-10 justify-start aria-pressed:bg-interactive-selected"
                    aria-pressed={() => ratio() === choice}
                    onClick={() => setAspect(choice)}
                  >
                    {ratioLabel(choice)}
                  </Button>
                ))}
              </PopoverContent>
            </Popover>
            <Button
              type="button"
              variant="ghost"
              class="h-10 rounded-full px-2 text-meta text-primary"
              aria-label={text("composer.attachments.resetCrop")}
              onClick={resetCrop}
              disabled={() => busy() || (!crop() && ratio() === "free" && !orientation())}
            >
              {text("composer.attachments.reset")}
            </Button>
          </>
        ) : (
          <>
            {(
              [
                ["select", MousePointer2, text("composer.attachments.selectMark")],
                ["pen", PenTool, text("composer.attachments.pen")],
                ["arrow", ArrowUpRight, text("composer.attachments.arrow")],
                ["box", Square, text("composer.attachments.rectangle")],
              ] as const
            ).map(([kind, Icon, label]) => (
              <IconButton
                tooltip
                type="button"
                class={button}
                label={label}
                aria-pressed={() => tool() === kind}
                onClick={() => {
                  if (active) return;
                  selection.set(-1);
                  tool.set(kind);
                  canvas.style.cursor = "";
                  draw();
                }}
              >
                <Icon size={18} />
              </IconButton>
            ))}
            <Popover open={palette} onOpenChange={palette.set}>
              <PopoverTrigger>
                {(trigger) => (
                  <IconButton
                    {...trigger}
                    tooltip
                    type="button"
                    class={button}
                    label={text("composer.attachments.inkColor")}
                  >
                    <span
                      class="size-4 rounded-full ring-1 ring-border-strong"
                      style={() => ({ "background-color": color() })}
                    />
                  </IconButton>
                )}
              </PopoverTrigger>
              <PopoverContent side="top" class="flex w-auto rounded-full p-1">
                {colors.map(([value, label]) => (
                  <IconButton
                    tooltip
                    type="button"
                    class="size-10 rounded-full"
                    label={label}
                    aria-pressed={() => color() === value}
                    onClick={() => {
                      color.set(value);
                      palette.set(false);
                    }}
                  >
                    <span
                      class={() =>
                        color() === value
                          ? "size-4 rounded-full ring-2 ring-current ring-offset-2"
                          : "size-4 rounded-full"
                      }
                      style={{ "background-color": value }}
                    />
                  </IconButton>
                ))}
              </PopoverContent>
            </Popover>
          </>
        )}
        <IconButton
          tooltip
          type="button"
          class={button}
          label={text("composer.attachments.undoMark")}
          disabled={() => busy() || !count()}
          onClick={() => {
            if (active) return;
            const previous = history.pop();
            if (!previous) return;
            selection.set(-1);
            switch (previous.kind) {
              case "geometry":
                orientation.set(previous.before.turns);
                crop.set(previous.before.crop);
                ratio.set(previous.before.ratio);
                marks = previous.before.marks;
                break;
              case "draw":
                marks.pop();
                break;
              case "crop":
                crop.set(previous.before);
                break;
              case "delete":
              case "transform":
                marks.splice(previous.index, previous.kind === "delete" ? 0 : 1, previous.before);
                if (tool.peek() === "select") selection.set(previous.index);
                break;
            }
            count.set(history.length);
            draw();
          }}
        >
          <Undo2 size={18} />
        </IconButton>
        <IconButton
          tooltip
          type="button"
          class={button}
          label={text("composer.attachments.cancelMarkup")}
          disabled={busy}
          onClick={props.cancel}
        >
          <X size={18} />
        </IconButton>
        <IconButton
          tooltip
          type="button"
          class={button}
          variant="default"
          label={text("composer.attachments.applyMarkup")}
          disabled={() => busy() || !count()}
          onClick={apply}
        >
          <Check size={18} />
        </IconButton>
      </div>
    </>
  );
}
