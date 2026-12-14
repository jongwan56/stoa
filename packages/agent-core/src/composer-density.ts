/**
 * How much of the agent's controls the Composer's toolbar shows for its width. It steps down as the
 * toolbar narrows: `full` shows every label and caret; `condensed` drops the carets and the effort's
 * label and gathers the provider options behind one control; `tight` also drops the mode's label;
 * `compact` folds the controls into the model control's sheet, keeping the model's label; and
 * `iconOnly` drops the model's label. Both folded steps keep the warning for a mode that skips
 * approvals. Each step needs a width estimated from the controls
 * present and the toolbar's metrics, and a step only changes once the width is 12px past its edge,
 * so a toolbar at a boundary does not flicker between two.
 */
import {
  type ControlFit,
  TOOLBAR_DISCS,
  TOOLBAR_LABEL_INSET,
  TOOLBAR_SPACING,
  toolbarGlyphs,
} from "@stoa/agent-core/controls-layout";

const STEPS = ["full", "condensed", "tight", "compact", "iconOnly"] as const;
export type ToolbarStep = (typeof STEPS)[number];

/** A provider option in the toolbar: a switch, or a choice that may show its value. */
export type OptionPresence = { type: "toggle" } | { type: "select"; label: string | null };

/** The controls the toolbar holds, and the text scale they are drawn at. */
export interface ToolbarContents {
  hasModel: boolean;
  hasThinking: boolean;
  hasMode: boolean;
  skipsApprovals?: boolean;
  features: readonly OptionPresence[];
  fontScale: number;
}

/** The sizes the toolbar's controls are drawn with on a touch or pointer layout. */
export function toolbarMetrics(sizing: ControlFit) {
  return {
    disc: TOOLBAR_DISCS[sizing],
    glyphs: toolbarGlyphs(sizing),
    gap: TOOLBAR_SPACING[sizing],
    /** Between a control's mark and its label, and before its caret. */
    markGap: 4,
    padding: TOOLBAR_LABEL_INSET,
    caret: 14,
  };
}
export type ToolbarMetrics = ReturnType<typeof toolbarMetrics>;

/** The width each step needs for `contents`. */
function stepWidths(
  contents: ToolbarContents,
  metrics: ToolbarMetrics,
): Record<ToolbarStep, number> {
  const scale = Number.isFinite(contents.fontScale) ? Math.max(1, contents.fontScale) : 1;
  const { disc, gap, markGap, padding, caret } = metrics;
  // A labelled control: its padding on both sides, its mark and the gap after it.
  const labelled = 2 * padding + metrics.glyphs.label.size + markGap;
  const steps: Record<"full" | "condensed" | "tight", number[]> = {
    full: [],
    condensed: [],
    tight: [],
  };
  const add = (full: number, condensed: number, tight: number) => {
    steps.full.push(full);
    steps.condensed.push(condensed);
    steps.tight.push(tight);
  };
  if (contents.hasModel)
    add(labelled + caret + 70 * scale, labelled + 60 * scale, labelled + 56 * scale);
  if (contents.hasThinking) add(labelled + markGap + caret + 48 * scale, disc, disc);
  if (contents.hasMode) {
    const named = labelled + 96 * scale;
    add(named + markGap + caret, named, disc);
  }
  if (contents.features.length) {
    // Gathered, the options are one disc; spread out, each is its disc and maybe its value.
    steps.condensed.push(disc);
    steps.tight.push(disc);
    for (const option of contents.features) {
      const value = option.type === "select" ? option.label : null;
      steps.full.push(
        value === null ? disc : disc + markGap + 2 * padding + [...value].length * 7 * scale,
      );
    }
  }
  const approvalWarning = contents.skipsApprovals ? disc + gap : 0;
  const row = (widths: number[]) =>
    widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * gap;
  return {
    full: row(steps.full),
    condensed: row(steps.condensed),
    tight: row(steps.tight),
    compact: labelled + 56 * scale + approvalWarning,
    iconOnly: approvalWarning,
  };
}

/** The fullest step at or below `least` that fits `width`, steady within 12px of `current`. */
export function toolbarStepFor(input: {
  width: number;
  current: ToolbarStep;
  contents: ToolbarContents;
  metrics: ToolbarMetrics;
  least?: ToolbarStep;
}): ToolbarStep {
  const needs = stepWidths(input.contents, input.metrics);
  const at = STEPS.indexOf(input.current);
  const from = STEPS.indexOf(input.least ?? "full");
  for (let index = from; index < STEPS.length; index++) {
    const step = STEPS[index] as ToolbarStep;
    // Fuller than now must clear the edge by 12px; the current step holds until 12px under it.
    const margin = index < at ? 12 : index === at ? -12 : 0;
    if (input.width >= needs[step] + margin) return step;
  }
  return "iconOnly";
}

/** What a step shows. */
export function stepPresentation(step: ToolbarStep) {
  return {
    showCarets: step === "full",
    showThinkingLabel: step === "full" || step === "compact",
    showModeLabel: step === "full" || step === "condensed",
    aggregateFeatures: step !== "full",
    foldControls: step === "compact" || step === "iconOnly",
    showModelLabel: step !== "iconOnly",
  };
}
export type StepPresentation = ReturnType<typeof stepPresentation>;

/**
 * Whether the model control in the sheet has room for the effort's label beside the model's:
 * `measuring` until both widths are known. A label that only just fits can still overflow by a
 * fraction of a pixel, so it needs to be narrower than the room.
 */
export function modelTriggerLabels(input: {
  hasThinking: boolean;
  room?: number;
  full?: number;
}): "measuring" | "modelAndThinking" | "model" {
  if (!input.hasThinking) return "model";
  if (input.room === undefined || input.full === undefined) return "measuring";
  return input.full < input.room ? "modelAndThinking" : "model";
}
