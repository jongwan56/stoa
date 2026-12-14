import {
  agentModelChoice,
  catalogEntry,
  controlHint,
  featureAccent,
  shortModelLabel,
} from "@stoa/agent-core/control-selection";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentModelDefinition } from "@stoa/agent-protocol/agent-types";
import { describe, expect, test } from "vitest";

test("the model, thinking and mode controls explain themselves in the App's language", () => {
  for (const control of ["mode", "model", "thinking"] as const)
    expect(controlHint(control)).toBe(text(`agentControls.hints.${control}`));
});

test("fast mode and speed warn, plan mode takes the primary color, and other options stay", () => {
  expect(
    ["fast_mode", "service_tier", "plan_mode", "auto_accept", "other"].map(featureAccent),
  ).toEqual(["yellow", "yellow", "blue", "green", null]);
});

test("a provider's catalog entry is found by its id", () => {
  const entries = [{ provider: "claude" }, { provider: "codex" }] as never[];
  expect(catalogEntry(entries, "codex")).toBe(entries[1]);
  expect(catalogEntry(entries, "gemini")).toBeNull();
  expect(catalogEntry(entries, null)).toBeNull();
  expect(catalogEntry(undefined, "codex")).toBeNull();
});

describe("which model and effort an agent shows", () => {
  const levels = ["low", "high", "xhigh"].map((id) => ({ id, label: id }));
  const catalog: AgentModelDefinition[] = [
    {
      provider: "claude",
      id: "atlas",
      label: "Atlas",
      aliases: ["atlas-1m", "shared"],
      thinkingOptions: levels,
      defaultThinkingOptionId: "high",
    },
    { provider: "claude", id: "orbit", label: "Orbit", isDefault: true, thinkingOptions: levels },
    { provider: "claude", id: "shared", label: "Named shared" },
  ];

  test("the running model wins over the asked one, and an alias finds its model", () => {
    expect(
      agentModelChoice({ models: catalog, runningModel: "atlas-1m", askedModel: "orbit" }),
    ).toMatchObject({ modelId: "atlas", modelLabel: "Atlas" });
    expect(agentModelChoice({ models: catalog, askedModel: " atlas-1m " })).toMatchObject({
      modelId: "atlas",
    });
    // An id names its own model before another model's alias does.
    expect(agentModelChoice({ models: catalog, askedModel: "shared" }).modelId).toBe("shared");
  });

  test("a running model outside the catalog falls back to the one asked for", () => {
    expect(
      agentModelChoice({ models: catalog, runningModel: "elsewhere", askedModel: "orbit" }),
    ).toMatchObject({ modelId: "orbit", modelLabel: "Orbit" });
  });

  test("nothing asked shows the catalog's default model and its first effort", () => {
    expect(agentModelChoice({ models: catalog })).toMatchObject({
      modelId: "orbit",
      effortId: "low",
      effortLabel: "낮음",
    });
    expect(agentModelChoice({ models: catalog, runningModel: "  " }).modelId).toBe("orbit");
  });

  test("the effort follows what runs, then what was asked, then the model's default", () => {
    const atlas = { models: catalog, askedModel: "atlas" };
    expect(
      agentModelChoice({ ...atlas, runningEffort: "low", askedEffort: "xhigh" }),
    ).toMatchObject({ effortId: "low", effortLabel: "낮음" });
    expect(
      agentModelChoice({ ...atlas, runningEffort: "gone", askedEffort: "xhigh" }),
    ).toMatchObject({ effortId: "xhigh", effortLabel: "매우 높음" });
    expect(agentModelChoice({ ...atlas, askedEffort: "default" }).effortId).toBe("high");
    expect(agentModelChoice(atlas).effortLabel).toBe("높음");
  });

  test("a model and effort the catalog cannot describe still show by their ids", () => {
    expect(
      agentModelChoice({ models: catalog, askedModel: "native", askedEffort: "max" }),
    ).toMatchObject({
      model: null,
      modelId: "native",
      modelLabel: "native",
      efforts: null,
      effortId: "max",
      effortLabel: "최대",
    });
    expect(agentModelChoice({ models: null })).toMatchObject({
      modelId: null,
      modelLabel: text("providerSelection.defaultModel"),
      effortId: null,
      effortLabel: text("agentControls.thinking.unknown"),
    });
  });
});

test.each([
  ["provider/atlas", "atlas"],
  ["catalog/team/atlas", "atlas"],
  ["Atlas Flash (20 tok/s, 20/20)", "Atlas Flash (20 tok/s, 20/20)"],
  ["team/Atlas Flash (20/20)", "Atlas Flash (20/20)"],
  ["/atlas", "/atlas"],
  ["atlas/", "atlas/"],
])("a model's short name drops its catalog path but keeps its own slashes (%s)", (label, short) => {
  expect(shortModelLabel(label)).toBe(short);
});
