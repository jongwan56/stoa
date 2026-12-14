import { text } from "@stoa/agent-core/i18n/text";
import { readModelCatalog } from "@stoa/agent-core/model-catalog";
import {
  chosenModelLabel,
  type DraftChoices,
  draftCommandTarget,
  draftEffortId,
  draftModeId,
  draftModelId,
  providerChoices,
  searchModelRows,
} from "@stoa/agent-core/provider-picker";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import { describe, expect, test } from "vitest";

const model = (id: string, fields: Partial<AgentModelDefinition> = {}): AgentModelDefinition => ({
  provider: "claude",
  id,
  label: id.toUpperCase(),
  ...fields,
});
const entry = (fields: Partial<ProviderSnapshotEntry>) =>
  ({ provider: "claude", enabled: true, status: "ready", ...fields }) as ProviderSnapshotEntry;

describe("the providers a model picker offers", () => {
  test("are the enabled ones, each with its pickable models described by their ids", () => {
    const [claude, ...rest] = providerChoices([
      entry({ label: "Claude", models: [model("opus"), model("hidden", { isSelectable: false })] }),
      entry({ provider: "codex", enabled: false }),
    ]);
    expect(rest).toEqual([]);
    expect(claude).toEqual({
      id: "claude",
      label: "Claude",
      models: {
        kind: "models",
        rows: [
          {
            key: "claude:opus",
            provider: "claude",
            providerLabel: "Claude",
            id: "opus",
            label: "OPUS",
            description: "opus",
            isDefault: undefined,
          },
        ],
      },
    });
  });

  test("offer the provider's own default when it lists no pickable model", () => {
    const [claude] = providerChoices([entry({ models: [] })]);
    expect(claude?.models).toMatchObject({
      kind: "models",
      rows: [
        { key: "claude:", id: "", label: text("providerSelection.defaultModel"), isDefault: true },
      ],
    });
  });

  test("say a provider loads, cannot be reached once disconnected, or why it failed", () => {
    const loading = entry({ status: "loading", models: undefined });
    expect(providerChoices([loading])[0]?.models).toEqual({ kind: "loading" });
    expect(providerChoices([loading], false)[0]?.models).toEqual({
      kind: "error",
      message: text("providerSelection.hostDisconnected"),
    });
    expect(providerChoices([entry({ status: "error", error: "login" })])[0]?.models).toEqual({
      kind: "error",
      message: "login",
    });
    expect(providerChoices([entry({ status: "unavailable" })])[0]?.models).toEqual({
      kind: "error",
      message: text("providerSelection.unavailable"),
    });
  });
});

test("the chosen model is named by its row, the typed id, or the provider's default", () => {
  const providers = providerChoices([
    entry({ models: [model("opus", { isDefault: true }), model("haiku")] }),
  ]);
  const label = (provider: string, chosen: string, loading = false) =>
    chosenModelLabel({ providers, provider, model: chosen, loading });
  expect(label("claude", "haiku")).toBe("HAIKU");
  expect(label("claude", "custom-1")).toBe("custom-1");
  expect(label("claude", "")).toBe("OPUS");
  expect(label("", "", true)).toBe(text("providerSelection.loading"));
  expect(label("", "")).toBe(text("providerSelection.selectModel"));
});

test("a model search ranks the best match first and keeps every row without a query", () => {
  const [claude] = providerChoices([
    entry({
      models: [model("sonnet", { description: "fast" }), model("opus-fast"), model("opus")],
    }),
  ]);
  const rows = claude?.models.kind === "models" ? claude.models.rows : [];
  expect(searchModelRows(rows, "").map((row) => row.id)).toEqual(["sonnet", "opus-fast", "opus"]);
  expect(searchModelRows(rows, "opus").map((row) => row.id)).toEqual(["opus", "opus-fast"]);
  expect(searchModelRows(rows, "zzz")).toEqual([]);
});

test("a Host's catalog lists each model once and fills a default effort it only marks", () => {
  const catalog = readModelCatalog([
    model("opus", { thinkingOptions: [{ id: "low" }, { id: "high", isDefault: true }] as never }),
    model("opus", { label: "Second" }),
    model("haiku", {
      defaultThinkingOptionId: "low",
      thinkingOptions: [{ id: "high", isDefault: true }] as never,
    }),
  ]);
  expect(catalog.map((entry) => [entry.label, entry.defaultThinkingOptionId])).toEqual([
    ["OPUS", "high"],
    ["HAIKU", "low"],
  ]);
});

describe("what a new agent's draft creates with", () => {
  const choices: DraftChoices = {
    provider: "codex",
    model: "",
    mode: "gone",
    effort: "",
    offeredModels: [model("gpt", { isDefault: true, defaultThinkingOptionId: "high" })],
    offeredModes: [{ id: "auto", label: "Auto" }],
  };

  test("falls back to the provider's default model, its effort and the first mode offered", () => {
    expect(draftModelId(choices)).toBe("gpt");
    expect(draftEffortId(choices, "gpt")).toBe("high");
    expect(draftModeId(choices, false)).toBe("auto");
    // While the modes load, the chosen mode stands.
    expect(draftModeId(choices, true)).toBe("gone");
  });

  test("needs a project and a provider before its commands can be listed", () => {
    const target = { choices, modelId: "gpt", effortId: "high" };
    expect(draftCommandTarget({ ...target, cwd: " " })).toEqual({ status: "no-project" });
    expect(
      draftCommandTarget({ ...target, choices: { ...choices, provider: null }, cwd: "/src" }),
    ).toEqual({ status: "no-provider" });
    expect(draftCommandTarget({ ...target, cwd: " /src " })).toEqual({
      status: "ready",
      config: {
        provider: "codex",
        cwd: "/src",
        modeId: "gone",
        model: "gpt",
        thinkingOptionId: "high",
      },
    });
  });
});
