import { openingPage, sheetModelsPage } from "@stoa/agent-core/model-route";
import type { ProviderChoice } from "@stoa/agent-core/provider-picker";
import { describe, expect, test } from "vitest";

const claude: ProviderChoice = { id: "claude", label: "Claude", models: { kind: "loading" } };
const codex: ProviderChoice = { id: "codex", label: "Codex", models: { kind: "loading" } };
const insideCodex = { kind: "provider", providerId: "codex", providerLabel: "Codex" };

describe("the page a model list opens on", () => {
  test("is the only provider's models", () => {
    expect(openingPage([codex], "", "")).toEqual(insideCodex);
  });

  test("is the chosen model's provider once a model is chosen", () => {
    expect(openingPage([claude, codex], "codex", "gpt-5.4")).toEqual(insideCodex);
    expect(openingPage([claude, codex], "codex", "")).toEqual({ kind: "all" });
    expect(openingPage([claude, codex], "gemini", "flash")).toEqual({ kind: "all" });
  });
});

describe("the model sheet's model row", () => {
  test("lets a new agent's draft browse every provider", () => {
    expect(
      sheetModelsPage({ providers: [codex], provider: "codex", canSwitchProvider: true }),
    ).toEqual({ kind: "all" });
  });

  test("keeps a running agent inside its provider, or the first listed", () => {
    const running = { canSwitchProvider: false };
    expect(sheetModelsPage({ ...running, providers: [claude, codex], provider: "codex" })).toEqual(
      insideCodex,
    );
    expect(sheetModelsPage({ ...running, providers: [codex], provider: "" })).toEqual(insideCodex);
    expect(sheetModelsPage({ ...running, providers: [], provider: "" })).toEqual({ kind: "all" });
  });
});
