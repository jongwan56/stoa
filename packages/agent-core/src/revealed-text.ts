/**
 * Streaming text as views show it: while it streams, what arrived since the last frame is revealed
 * over the next frames instead of all at once (`text-reveal`); once complete, all of it. The first
 * text shows whole. Pacing needs grapheme segmentation and animation frames; without them the text
 * shows as it comes.
 */
import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view/reactive";
import {
  ANSWER_FPS,
  advance,
  canPace as canSegment,
  isRevealed,
  nextFrame,
  retarget,
  revealAll,
  shownText,
} from "./text-reveal";

/** An answer follows the tail at 20 Hz. Away from the tail keep its layout growing
 * without replaying each intermediate frame. Other streams keep their original cadence. */
export type AnswerPosition = "visible" | "near" | "far";

export function revealedText(
  text: Accessor<string>,
  streaming: Accessor<boolean>,
  position?: Accessor<AnswerPosition>,
): Accessor<string> {
  const canPace = canSegment() && typeof requestAnimationFrame === "function";
  // Only publish displayed text. A new target alone must not rerun Markdown or segment
  // the already visible prefix between frames.
  let reveal = revealAll(untrack(text));
  const displayed = signal(reveal.text);
  let frame: number | null = null;
  let lastFrameAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 0;

  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    lastFrameAt = null;
    clearTimeout(timer);
    timer = undefined;
  };
  const step = (now: number) => {
    frame = null;
    const elapsed = nextFrame(lastFrameAt, now, position ? ANSWER_FPS : 60);
    if (elapsed) {
      lastFrameAt = elapsed.at;
      reveal = advance(reveal, elapsed.elapsedMs);
      displayed.set(shownText(reveal, true));
    }
    if (isRevealed(reveal)) lastFrameAt = null;
    else frame = requestAnimationFrame(step);
  };

  const flush = () => {
    timer = undefined;
    reveal = revealAll(reveal.text);
    displayed.set(shownText(reveal, true));
  };

  effect(() => {
    const target = text();
    if (!canPace || !streaming()) {
      stop();
      delay = 0;
      reveal = revealAll(target);
      displayed.set(target);
      return;
    }

    const where = position?.();
    const nextDelay = where === "far" ? 250 : where === "near" ? 100 : 0;
    const first = !reveal.text;
    reveal = retarget(reveal, target);
    if (delay !== nextDelay) {
      stop();
      delay = nextDelay;
      flush();
    } else if (delay) {
      // Throttle, not debounce: steady output still advances the scrollbar.
      timer ??= setTimeout(flush, delay);
    } else if (first || isRevealed(reveal)) {
      flush();
    } else {
      frame ??= requestAnimationFrame(step);
    }
  });
  onCleanup(stop);

  return displayed;
}
