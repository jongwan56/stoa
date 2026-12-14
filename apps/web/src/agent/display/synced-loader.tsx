import {
  getSyncedLoaderDotOpacity,
  getSyncedLoaderStep,
  SYNCED_LOADER_DOT_COUNT,
  SYNCED_LOADER_DURATION_MS,
} from "@stoa/agent-core/components/synced-loader-state";
import { type Child, effect, onCleanup } from "@stoa/view";
import { mediaQuery } from "@/ui/media";
import { surfaceActive } from "@/ui/surface";

const SVG_NS = "http://www.w3.org/2000/svg";

/** How long one lit pattern stays. */
const STEP_MS = SYNCED_LOADER_DURATION_MS / SYNCED_LOADER_DOT_COUNT;

/** The dots of every loader following the clock, and the clock that lights them. */
const following = new Set<readonly SVGCircleElement[]>();
let tick: ReturnType<typeof setTimeout> | undefined;
let lit = -1;

function light(dots: readonly SVGCircleElement[], step: number) {
  for (const [index, dot] of dots.entries())
    dot.setAttribute("fill-opacity", String(getSyncedLoaderDotOpacity(step, index)));
}

/** Lights the current step on every loader, then sleeps until the next step is due. */
function wake() {
  tick = undefined;
  if (following.size === 0) {
    lit = -1;
    return;
  }
  const now = Date.now();
  const step = getSyncedLoaderStep(now);
  if (step !== lit) {
    lit = step;
    for (const dots of following) light(dots, step);
  }
  tick = setTimeout(wake, STEP_MS - (now % STEP_MS) + 1);
}

function follow(dots: readonly SVGCircleElement[]) {
  following.add(dots);
  light(dots, getSyncedLoaderStep(Date.now()));
  if (tick === undefined) tick = setTimeout(wake, 0);
  onCleanup(() => following.delete(dots));
}

/**
 * The Host's working mark: six dots in two columns whose lit pattern walks round the grid. Every
 * loader reads its step from the wall clock, so loaders that appeared at different moments light
 * the same dots, and the clock sleeps between steps. The grid fills `size` along its tall side. A
 * loader on a hidden surface stops following the clock, and one shown to a reader who asked for
 * less motion keeps its first pattern.
 */
export function SyncedLoader(props: { size?: number; color?: string }): Child {
  const size = props.size ?? 10;
  // The two gaps are whole px and the dots share the rest exactly, so the grid fills its box.
  const gap = Math.max(1, Math.round(size * 0.12));
  const dot = Math.max(2, (size - gap * 2) / 3);
  const width = dot * 2 + gap;
  const height = dot * 3 + gap * 2;
  const radius = dot / 2;
  const fill = props.color ?? "currentColor";
  const active = surfaceActive();
  const still = mediaQuery("(prefers-reduced-motion: reduce)");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("aria-hidden", "true");
  // SVG `fill-opacity` paints inside the host's layer without CSS `opacity` compositor promotion.
  const dots = Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (_, index) => {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", String((index % 2) * (dot + gap) + radius));
    circle.setAttribute("cy", String(Math.floor(index / 2) * (dot + gap) + radius));
    circle.setAttribute("r", String(radius));
    circle.setAttribute("fill", fill);
    circle.setAttribute("fill-opacity", String(getSyncedLoaderDotOpacity(0, index)));
    svg.append(circle);
    return circle;
  });
  effect(() => {
    if (still()) light(dots, 0);
    else if (active()) follow(dots);
  });
  return (
    <div
      class="flex shrink-0 items-center justify-center"
      style={{ width: `${size}px`, height: `${size}px` }}
    >
      {svg}
    </div>
  );
}
