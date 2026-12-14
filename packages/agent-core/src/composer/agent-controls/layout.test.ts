import {
  modelTriggerLabels,
  stepPresentation,
  type ToolbarContents,
  type ToolbarStep,
  toolbarMetrics,
  toolbarStepFor,
} from "@stoa/agent-core/composer-density";
import { describe, expect, test } from "vitest";

const oneToggle = [{ type: "toggle" }] satisfies ToolbarContents["features"];
const provider: ToolbarContents = {
  hasModel: true,
  hasThinking: true,
  hasMode: true,
  fontScale: 1,
  features: oneToggle,
};
type Step = Parameters<typeof toolbarStepFor>[0];

/** The step a toolbar `width` wide takes from `current`. */
function size(
  width: number,
  current: ToolbarStep,
  overrides: Partial<Pick<Step, "contents" | "metrics" | "least">> = {},
) {
  return toolbarStepFor({
    width,
    current,
    metrics: toolbarMetrics("pointer"),
    contents: provider,
    ...overrides,
  });
}

describe("the Pane's provider toolbar", () => {
  test.each([
    [
      "full",
      {
        showCarets: true,
        showThinkingLabel: true,
        showModeLabel: true,
        aggregateFeatures: false,
        foldControls: false,
        showModelLabel: true,
      },
    ],
    [
      "condensed",
      {
        showCarets: false,
        showThinkingLabel: false,
        showModeLabel: true,
        aggregateFeatures: true,
        foldControls: false,
      },
    ],
    ["tight", { showModeLabel: false, foldControls: false, showModelLabel: true }],
    ["compact", { foldControls: true, showModelLabel: true }],
    ["iconOnly", { foldControls: true, showModelLabel: false }],
  ] as const)("lays out the %s presentation at the matching stage", (density, flags) => {
    expect(stepPresentation(density)).toMatchObject(flags);
  });

  test.each([
    [420, "full", "full"],
    [380, "full", "condensed"],
    [290, "condensed", "condensed"],
    [280, "condensed", "tight"],
    [300, "tight", "tight"],
    [312, "tight", "condensed"],
  ] as const)("at %spx holds or changes the %s layout to %s", (width, current, expected) => {
    expect(size(width, current)).toBe(expected);
  });

  test("the width budget accounts for additional options and enlarged text", () => {
    const select = { type: "select", label: "Tools" } as const;
    expect(size(430, "condensed")).toBe("full");
    expect(
      size(430, "condensed", { contents: { ...provider, features: [...oneToggle, select] } }),
    ).toBe("condensed");
    expect(size(430, "condensed", { contents: { ...provider, fontScale: 1.25 } })).toBe(
      "condensed",
    );
    expect(size(430, "full")).toBe("full");
    expect(
      size(430, "full", {
        contents: {
          ...provider,
          features: [{ type: "select", label: "A longer localized option label on the toolbar" }],
        },
      }),
    ).toBe("condensed");
  });

  test("the toolbar budgets room for the folded warning disc", () => {
    for (const fit of ["pointer", "touch"] as const) {
      const metrics = toolbarMetrics(fit);
      const warning = { ...provider, skipsApprovals: true };
      const normal = (width: number) => size(width, "compact", { metrics });
      const warned = (width: number) => size(width, "compact", { contents: warning, metrics });
      const firstCompact = Array.from({ length: 200 }, (_, width) => width).find(
        (width) => normal(width) === "compact",
      );
      expect(firstCompact).toBeDefined();
      const width = (firstCompact ?? 0) + metrics.disc + metrics.gap;
      expect(warned(width - 1)).toBe("iconOnly");
      expect(warned(width)).toBe("compact");
    }
  });

  test("with the same width touch controls condense before pointer controls", () => {
    expect(size(400, "full")).toBe("full");
    expect(size(400, "full", { metrics: toolbarMetrics("touch") })).toBe("condensed");
  });

  test("the service-tier selector uses the icon's width when no label is drawn", () => {
    const contents = {
      ...provider,
      features: [{ type: "select", label: null }, ...oneToggle],
    } satisfies ToolbarContents;
    expect(size(502, "condensed", { contents })).toBe("full");
  });

  test.each([
    [280, "full", "tight"],
    [240, "tight", "tight"],
    [180, "tight", "compact"],
    [64, "compact", "iconOnly"],
  ] as const)(
    "a docked tablet Pane at %spx grows from the %s presentation into %s",
    (width, current, expected) => {
      const contents = { ...provider, features: [...oneToggle, ...oneToggle] };
      expect(size(width, current, { contents, metrics: toolbarMetrics("touch") })).toBe(expected);
    },
  );

  test.each([
    [600, "compact"],
    [96, "compact"],
    [64, "iconOnly"],
  ] as const)(
    "a compact editor at %spx starts at or below its folded presentation",
    (width, expected) => {
      expect(
        size(width, "compact", {
          metrics: toolbarMetrics("touch"),
          least: "compact",
          contents: { ...provider, features: [] },
        }),
      ).toBe(expected);
    },
  );

  test.each([
    ["pointer", 28, 16, "muted", 4],
    ["touch", 36, 20, "foreground", 0],
  ] as const)(
    "the %s toolbar uses a shared shell, label and glyph geometry",
    (sizing, disc, glyphSize, tone, gap) => {
      const metrics = toolbarMetrics(sizing);
      expect(metrics).toMatchObject({
        disc,
        gap,
        padding: 8,
        glyphs: { icon: { size: glyphSize, tone }, label: { size: glyphSize, tone: "muted" } },
      });
      if (sizing === "pointer") expect(metrics).toMatchObject({ markGap: 4, caret: 14 });
    },
  );
});

test.each([
  [true, 191, 190, "modelAndThinking"],
  [true, 203, 203, "model"],
  [true, 189.5, 190, "model"],
  [true, 90, 190, "model"],
  [true, undefined, undefined, "measuring"],
  [true, 300, undefined, "measuring"],
  [true, undefined, 120, "measuring"],
  [false, undefined, undefined, "model"],
] as const)(
  "chooses the visible labels with thinking=%s, available=%s and full=%s",
  (hasThinking, room, full, expected) => {
    expect(modelTriggerLabels({ hasThinking, room, full })).toBe(expected);
  },
);
