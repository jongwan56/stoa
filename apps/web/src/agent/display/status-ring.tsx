import { STATE_MARK } from "@stoa/agent-core/ui-tokens";
import type { Child } from "@stoa/view";
import { rotateRing } from "@/ui/rotate-ring";

/**
 * The running ring round the state dot, in px: a gap, then the stroke. Its frame adds a halo of
 * backdrop on every side, which cuts it out of an icon it overlaps.
 */
const RING_GAP = 1.5;
const RING_STROKE = 1.5;
export const RING_HALO = 1;
const RING_SIZE = STATE_MARK.dot + 2 * (RING_GAP + RING_STROKE);
const FRAME_SIZE = RING_SIZE + 2 * RING_HALO;
/** The faint full circle, the brighter quarter turning round it, and how long a turn takes. */
const TRACK_OPACITY = 0.3;
const SWEEP_OPACITY = 0.9;
const TURN_MS = 900;

/**
 * Where to put the ring, as the outset from a corner, so that it is centred where a mark of
 * `diameter` placed at `outset` would be.
 */
export function ringOutset(outset: number, diameter: number): number {
  return outset - (FRAME_SIZE - diameter) / 2;
}

/** What marks a running Agent is drawn in: Stoa's running color. */
export const RUNNING_COLOR = "var(--primary)";

/**
 * The surfaces a mark can be punched out of, as the opaque paint under them: the field fill of
 * cards and the Composer, and the selected fill of a pressed row, each laid over the Pane's surface.
 */
export const BACKDROPS = {
  field: "--field",
  selected: "--interactive-selected",
} as const;

export type Backdrop = keyof typeof BACKDROPS;

/** The opaque paint of `backdrop`, for an element's style. */
export function backdropPaint(backdrop: Backdrop): Record<string, string> {
  const fill = BACKDROPS[backdrop];
  return {
    "background-color": "var(--surface)",
    "background-image": `linear-gradient(var(${fill}), var(${fill}))`,
  };
}

const ring = (color: string, opacity: number) => ({
  width: `${RING_SIZE}px`,
  height: `${RING_SIZE}px`,
  "border-radius": "9999px",
  "border-width": `${RING_STROKE}px`,
  "border-style": "solid",
  "border-color": color,
  opacity,
});

/**
 * A running Agent: a dot in the middle of a faint circle, round which a brighter quarter turns, all
 * in the running color. Rings keep time with the document rather than with when they appeared, so a
 * new one turns in step with those already on screen. Given a `backdrop`, the ring's frame is filled
 * with it and looks cut out of an icon it overlaps.
 */
export function StatusRing(props: { backdrop?: Backdrop | null } = {}): Child {
  const frame = `${FRAME_SIZE}px`;
  const dot = `${STATE_MARK.dot}px`;
  return (
    <div
      class="relative flex shrink-0 items-center justify-center rounded-full"
      style={{
        width: frame,
        height: frame,
        ...(props.backdrop ? backdropPaint(props.backdrop) : {}),
      }}
    >
      <div class="absolute" style={ring(RUNNING_COLOR, TRACK_OPACITY)} />
      <div
        ref={(element) => rotateRing(element, TURN_MS)}
        class="absolute"
        style={{ width: `${RING_SIZE}px`, height: `${RING_SIZE}px` }}
      >
        <div
          style={{
            ...ring("transparent", SWEEP_OPACITY),
            "border-top-color": RUNNING_COLOR,
          }}
        />
      </div>
      <div
        class="rounded-full"
        style={{ width: dot, height: dot, "background-color": RUNNING_COLOR }}
      />
    </div>
  );
}
