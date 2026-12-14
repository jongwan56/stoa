import {
  stepPresentation,
  type ToolbarContents,
  type ToolbarStep,
  toolbarMetrics,
  toolbarStepFor,
} from "@stoa/agent-core/composer-density";
import { controlFit } from "@stoa/agent-core/controls-layout";
import { type Accessor, computed, effect, onCleanup, signal, untrack } from "@stoa/view";
import { measureAgentWidth } from "../../agent-layout-metrics";
import type { ToolbarLayout } from "./control";

/**
 * How much the Composer's toolbar shows, from its width: carets and labels go first, then the
 * provider options gather behind one control, and last every control folds into the model's
 * sheet. A compact Composer starts folded. When the controls fold or unfold, `onFold` closes what
 * they had open.
 */
export function toolbarDensity(options: {
  compactScreen: Accessor<boolean>;
  /** Whether the Composer is compact, which folds the controls whatever the width. */
  compactComposer: Accessor<boolean>;
  controls: Accessor<ToolbarContents>;
  onFold(): void;
}) {
  const sizing = computed(() => controlFit(options.compactScreen()));
  const geometry = computed(() => toolbarMetrics(sizing()));
  const floor = computed((): ToolbarStep => (options.compactComposer() ? "compact" : "full"));
  const density = signal<ToolbarStep>(untrack(floor));
  let toolbar: HTMLElement | undefined;

  const measure = () => {
    if (!toolbar) return;
    const width = measureAgentWidth(toolbar, "composerToolbar");
    if (width <= 0) return;
    const current = density.peek();
    const next = toolbarStepFor({
      width,
      current,
      contents: untrack(options.controls),
      metrics: untrack(geometry),
      least: untrack(floor),
    });
    if (next === current) return;
    const folds = (level: ToolbarStep) => stepPresentation(level).foldControls;
    if (folds(current) !== folds(next)) options.onFold();
    density.set(next);
  };
  // Other controls or glyph sizes need another look even at the same width.
  effect(() => {
    options.controls();
    geometry();
    floor();
    untrack(measure);
  });

  const layout = computed(
    (): ToolbarLayout => ({
      glyphs: geometry().glyphs,
      presentation: stepPresentation(density()),
    }),
  );
  return {
    sizing,
    layout,
    /** The toolbar element, whose width decides. */
    attach(element: HTMLElement) {
      toolbar = element;
      const resized = new ResizeObserver(measure);
      resized.observe(element);
      onCleanup(() => resized.disconnect());
    },
  };
}
