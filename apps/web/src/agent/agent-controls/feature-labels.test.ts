import type { AgentOptionControl } from "@stoa/agent-protocol/agent-types";
import { describe, expect, it } from "vitest";
import { featureChoiceLabel, featureLabel, featureTooltip } from "./feature-labels";

const CLAUDE_FAST: AgentOptionControl = {
  type: "toggle",
  key: "fast_mode",
  label: "Fast",
  tooltip: "Toggle fast mode",
};
const CODEX_SPEED: AgentOptionControl = {
  type: "select",
  key: "service_tier",
  label: "Speed",
  tooltip: "Select speed",
  defaultValue: "default",
  choices: [
    { value: "default", label: "Normal" },
    { value: "fast", label: "Fast" },
    { value: "flex", label: "Flex" },
  ],
};
const CODEX_PLAN: AgentOptionControl = {
  type: "toggle",
  key: "plan_mode",
  label: "Plan",
  tooltip: "Toggle plan mode",
};
const EFFORT: AgentOptionControl = {
  type: "select",
  key: "effort",
  label: "Effort",
  choices: [{ value: "quick", label: "Quick" }],
};

describe("provider option controls in Korean", () => {
  it("names Claude's fast mode and Codex's speed and plan mode by provider and feature ID", () => {
    expect(featureLabel("claude", CLAUDE_FAST)).toBe("빠른 모드");
    expect(featureTooltip("claude", CLAUDE_FAST)).toBe("빠른 모드 전환");
    expect(featureLabel("codex", CODEX_SPEED)).toBe("속도");
    expect(featureTooltip("codex", CODEX_SPEED)).toBe("속도 선택");
    expect(featureLabel("codex", CODEX_PLAN)).toBe("계획");
    expect(featureTooltip("codex", CODEX_PLAN)).toBe("계획 모드 전환");
  });

  it("names a feature by its own provider only, keeping another provider's words and states", () => {
    // Another agent may define its own `fast_mode`, whose tooltip says when the model ignores it.
    const otherInactive: AgentOptionControl = {
      type: "toggle",
      key: "fast_mode",
      label: "Fast",
      tooltip: "Fast is enabled but does not apply to this model.",
    };
    expect(featureLabel("my-agent", otherInactive)).toBe("Fast");
    expect(featureTooltip("my-agent", otherInactive)).toBe(
      "Fast is enabled but does not apply to this model.",
    );
    expect(featureTooltip("my-agent", { key: "fast_mode", label: "Fast" })).toBe("Fast");
    // Codex's controls are not Claude's, nor the other way round.
    expect(featureLabel("claude", CODEX_PLAN)).toBe("Plan");
    expect(featureLabel("codex", CLAUDE_FAST)).toBe("Fast");
    expect(featureLabel("claude.fast_mode", { key: "label", label: "Odd" })).toBe("Odd");
  });

  it("names a select's choices by their option IDs", () => {
    const [normal, fast] = CODEX_SPEED.type === "select" ? CODEX_SPEED.choices : [];
    expect(normal && featureChoiceLabel("codex", CODEX_SPEED, normal)).toBe("보통");
    expect(fast && featureChoiceLabel("codex", CODEX_SPEED, fast)).toBe("빠르게");
  });

  it("keeps the runtime's words for what the App does not name", () => {
    const flex = CODEX_SPEED.type === "select" ? CODEX_SPEED.choices[2] : undefined;
    expect(flex && featureChoiceLabel("codex", CODEX_SPEED, flex)).toBe("Flex");
    expect(featureLabel("claude", EFFORT)).toBe("Effort");
    // Without a tooltip of its own a control is described by its name.
    expect(featureTooltip("claude", EFFORT)).toBe("Effort");
    expect(featureLabel("claude", { key: "fast_mode.label", label: "Odd" })).toBe("Odd");
    expect(featureChoiceLabel("claude", EFFORT, { value: "a.b", label: "Dotted" })).toBe("Dotted");
  });

  it("names a control without a tooltip of its own by its translated name", () => {
    expect(featureTooltip("claude", { key: "fast_mode", label: "Fast" })).toBe("빠른 모드");
  });
});
