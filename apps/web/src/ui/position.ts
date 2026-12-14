/**
 * Places a popup against its anchor and keeps it there while either moves. The positioner gets
 * `--anchor-width`, `--anchor-height`, `--available-width`, `--available-height` and
 * `--transform-origin`, and it and the popup get `data-side` and `data-align`.
 */
import {
  autoUpdate,
  computePosition,
  flip,
  offset,
  type Placement,
  shift,
  size,
  type VirtualElement,
} from "@floating-ui/dom";

export type Side = "top" | "bottom" | "left" | "right";
export type Align = "start" | "center" | "end";

export interface PositionOptions {
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  /** Space kept between the popup and the viewport's edges. */
  collisionPadding?: number;
  /** Keep a submenu in view when there is no room on either side of its parent. */
  shiftCrossAxis?: boolean;
}

export type Anchor = Element | VirtualElement;

/** An anchor at a point, such as where a context menu was asked for. */
export function pointAnchor(x: number, y: number, contextElement?: Element): VirtualElement {
  return {
    contextElement,
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
  };
}

/** Rounds to the device's pixel grid so text stays sharp. */
function snap(value: number): number {
  const ratio = window.devicePixelRatio || 1;
  return Math.round(value * ratio) / ratio;
}

function placementOf(options: PositionOptions): Placement {
  const side = options.side ?? "bottom";
  const align = options.align ?? "center";
  return (align === "center" ? side : `${side}-${align}`) as Placement;
}

/** The placement's middleware; it gives `positioner` the anchor's size and the space it has. */
function middleware(positioner: HTMLElement, options: PositionOptions) {
  const padding = options.collisionPadding ?? 5;
  return [
    offset({ mainAxis: options.sideOffset ?? 0, alignmentAxis: options.alignOffset ?? 0 }),
    flip({ padding }),
    shift({ padding, crossAxis: options.shiftCrossAxis }),
    size({
      padding,
      apply({ availableWidth, availableHeight, rects }) {
        positioner.style.setProperty("--available-width", `${availableWidth}px`);
        positioner.style.setProperty("--available-height", `${availableHeight}px`);
        positioner.style.setProperty("--anchor-width", `${rects.reference.width}px`);
        positioner.style.setProperty("--anchor-height", `${rects.reference.height}px`);
      },
    }),
  ];
}

/**
 * Gives `positioner` the anchor's size and the space it would have beside the anchor, without
 * placing it there, for a popup that places itself.
 */
export async function measureAnchor(
  positioner: HTMLElement,
  anchor: Anchor,
  options: PositionOptions = {},
): Promise<void> {
  await computePosition(anchor, positioner, {
    strategy: "absolute",
    placement: placementOf(options),
    middleware: middleware(positioner, options),
  });
}

/** Positions `positioner` against `anchor` until the returned function stops it. */
export function position(
  positioner: HTMLElement,
  popup: HTMLElement,
  anchor: Anchor,
  options: PositionOptions = {},
): () => void {
  positioner.style.position = "absolute";
  positioner.style.left = "0px";
  positioner.style.top = "0px";

  const update = async () => {
    const result = await computePosition(anchor, positioner, {
      strategy: "absolute",
      placement: placementOf(options),
      middleware: middleware(positioner, options),
    });
    const [placedSide, placedAlign = "center"] = result.placement.split("-") as [Side, Align?];
    positioner.style.transform = `translate(${snap(result.x)}px, ${snap(result.y)}px)`;
    // Grow from the anchor's middle on the side facing it, as the popup's animation origin.
    const anchorRect = "getBoundingClientRect" in anchor ? anchor.getBoundingClientRect() : null;
    const gap = options.sideOffset ?? 0;
    if (anchorRect) {
      const rect = positioner.getBoundingClientRect();
      const x = anchorRect.left + anchorRect.width / 2 - rect.left;
      const y = anchorRect.top + anchorRect.height / 2 - rect.top;
      positioner.style.setProperty(
        "--transform-origin",
        placedSide === "top"
          ? `${x}px calc(100% + ${gap}px)`
          : placedSide === "bottom"
            ? `${x}px ${-gap}px`
            : placedSide === "left"
              ? `calc(100% + ${gap}px) ${y}px`
              : `${-gap}px ${y}px`,
      );
    }
    for (const element of [positioner, popup]) {
      element.setAttribute("data-side", placedSide);
      element.setAttribute("data-align", placedAlign);
    }
  };
  return autoUpdate(anchor, positioner, () => void update());
}
