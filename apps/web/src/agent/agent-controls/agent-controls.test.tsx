// @vitest-environment jsdom

import type { DraftControls } from "@stoa/agent-core/composer/agent-controls/types";
import { paneResources } from "@stoa/agent-core/pane-resources";
import type { Toaster } from "@stoa/agent-core/toast";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import type { NativeSettingsOutcome } from "@stoa/agent-protocol/host-wire";
import type { Child } from "@stoa/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clientFixture, mountView, paneModel, settle } from "../test-kit";
import { AgentControls, type ControlsHost, DraftAgentControls } from "./agent-controls";
import {
  createNativeSettings,
  type NativeSettings,
  NativeSettingsContext,
  outcomeMessage,
} from "./native-settings";

const screen = vi.hoisted(() => ({ setCompact: (_compact: boolean) => {} }));
vi.mock("@stoa/agent-core/constants/layout", async () => {
  const { signal } = await import("@stoa/view");
  const compact = signal(false);
  screen.setCompact = compact.set;
  return { isNarrowWindow: compact };
});

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeEach(() => {
  paneResources.clear();
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
  screen.setCompact(false);
});

async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const button = (name: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((element) => {
    const label = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
const option = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (element) => element.getAttribute("aria-label") === name,
  );
const optionNames = () =>
  [...document.querySelectorAll('[role="option"]')].map((element) =>
    element.getAttribute("aria-label"),
  );

const efforts = ["low", "medium", "high"].map((id) => ({ id, label: id }));
const opus: AgentModelDefinition = {
  provider: "claude",
  id: "claude-opus",
  label: "Opus",
  description: "Deep work",
  isDefault: true,
  thinkingOptions: efforts,
  defaultThinkingOptionId: "medium",
};
const sonnet: AgentModelDefinition = {
  provider: "claude",
  id: "claude-sonnet",
  label: "Sonnet",
  description: "Everyday",
  thinkingOptions: efforts,
};
const claudeEntry: ProviderSnapshotEntry = {
  provider: "claude",
  label: "claude",
  enabled: true,
  status: "ready",
  models: [opus, sonnet],
  modes: [
    { id: "default", label: "Default", icon: "ShieldQuestionMark" },
    { id: "plan", label: "Plan", icon: "ShieldPlus" },
  ],
} as ProviderSnapshotEntry;

function recordingToast() {
  const shown: string[] = [];
  const errors: unknown[] = [];
  const toast: Toaster = {
    show: (message: string) => {
      shown.push(message);
      return () => {};
    },
    copied() {},
    error: (cause) => {
      errors.push(cause);
    },
  };
  return { toast, shown, errors };
}

function host(toast: Toaster): ControlsHost & { closes: number } {
  const record = {
    toast,
    closes: 0,
    closed: () => {
      record.closes += 1;
    },
  };
  return record;
}

/** The Pane's saving of choices, recording what it was asked to save. */
function savings(toast: Toaster, outcome: Partial<NativeSettingsOutcome> = {}) {
  const saved: unknown[] = [];
  const settings = createNativeSettings(async (input) => {
    saved.push(input);
    return {
      saved: ["model"],
      overridden: [],
      sessionOnly: [],
      ...outcome,
    } as NativeSettingsOutcome;
  }, toast);
  return { settings, saved };
}

function withSettings(settings: NativeSettings | null, view: () => Child) {
  return <NativeSettingsContext.Provider value={settings}>{view()}</NativeSettingsContext.Provider>;
}

function runningClaude(methods: Parameters<typeof clientFixture>[0] = {}) {
  const client = clientFixture({
    getProvidersSnapshot: async () => ({ entries: [claudeEntry] }) as never,
    ...methods,
  });
  return paneModel({
    agent: {
      provider: "claude",
      model: "claude-opus",
      thinkingOptionId: "medium",
      currentModeId: "default",
      availableModes: claudeEntry.modes ?? [],
      controls: [
        {
          type: "toggle",
          key: "fast_mode",
          label: "Fast",
          tooltip: "Toggle fast mode",
          icon: "zap",
        },
      ],
      options: { fast_mode: false },
    },
    features: { providersSnapshot: true },
    client,
  });
}

describe("a running agent's controls", () => {
  test("name the model, effort and mode with their values once the catalog answers", async () => {
    const { toast } = recordingToast();
    const model = runningClaude();
    mountView(
      () =>
        withSettings(null, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();
    expect(button(/^모델 선택 · /)?.getAttribute("aria-label")).toBe("모델 선택 · Opus");
    expect(button(/^추론 강도 · /)?.getAttribute("aria-label")).toBe("추론 강도 · 보통");
    expect(button(/^권한 모드 · /)).toBeDefined();
    expect(button("빠른 모드 전환")).toBeDefined();
  });

  test("an effort choice goes to the Host and, once made, into the agent's own settings", async () => {
    const { toast, shown } = recordingToast();
    const asked: unknown[] = [];
    const model = runningClaude({
      setAgentThinkingOption: async (...args: unknown[]) => {
        asked.push(args);
        return null;
      },
    } as never);
    const { settings, saved } = savings(toast);
    mountView(
      () =>
        withSettings(settings, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();
    button(/^추론 강도 · /)?.click();
    await frames();
    expect(optionNames()).toEqual(["낮음", "보통", "높음"]);
    option("높음")?.click();
    await frames();
    expect(asked).toEqual([["fixture-pane", "high"]]);
    expect(saved).toEqual([
      {
        provider: "claude",
        choices: { thinkingOptionId: "high", thinkingModel: "claude-opus" },
      },
    ]);
    expect(shown).toEqual(["에이전트 설정에 저장했습니다"]);
  });

  test("a change the Host refuses shows as a toast and is not saved", async () => {
    const { toast, errors } = recordingToast();
    const cause = new Error("model unavailable");
    const model = runningClaude({
      setAgentModel: async () => {
        throw cause;
      },
    } as never);
    const { settings, saved } = savings(toast);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mountView(
      () =>
        withSettings(settings, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();
    button(/^모델 선택 · /)?.click();
    await frames();
    document.querySelector<HTMLElement>('[data-testid="model-row-claude-claude-sonnet"]')?.click();
    await frames();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(cause);
    expect(saved).toEqual([]);
  });

  test("an on/off option flips at a press in the toolbar", async () => {
    const { toast } = recordingToast();
    const patches: unknown[] = [];
    const model = runningClaude({
      setAgentOptions: async (_agent: string, patch: unknown) => {
        patches.push(patch);
      },
    } as never);
    const record = host(toast);
    mountView(
      () =>
        withSettings(null, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={record}
          />
        )),
      {},
    );
    await frames();
    button("빠른 모드 전환")?.click();
    await frames();
    expect(patches).toEqual([{ fast_mode: true }]);
    // The Composer takes the cursor back after a control that acted at once.
    expect(record.closes).toBe(1);
  });

  test("mode auto-saves as the default", async () => {
    const { toast } = recordingToast();
    const modes: string[] = [];
    const model = runningClaude({
      setAgentMode: async (_agent: string, mode: string) => {
        modes.push(mode);
        return null;
      },
    } as never);
    const { settings, saved } = savings(toast);
    mountView(
      () =>
        withSettings(settings, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();

    button(/^권한 모드 · /)?.click();
    await frames();
    expect(button("기본값으로 저장")).toBeUndefined();
    option("계획 모드")?.click();
    await frames();
    expect(modes).toEqual(["plan"]);
    expect(saved).toEqual([{ provider: "claude", choices: { modeId: "plan" } }]);
  });
});

describe("a new agent's draft controls", () => {
  function draft(fields: Partial<DraftControls> = {}): DraftControls & { picks: unknown[] } {
    const picks: unknown[] = [];
    return {
      picks,
      serverId: "stoa:fixture-pane",
      provider: "claude",
      providers: [
        {
          id: "claude",
          label: "claude",
          models: {
            kind: "models",
            rows: [opus, sonnet].map((model) => ({
              key: `claude:${model.id}`,
              provider: "claude",
              providerLabel: "claude",
              id: model.id,
              label: model.label,
              description: model.description,
            })),
          },
        },
        { id: "codex", label: "codex", models: { kind: "error", message: "로그인이 필요합니다" } },
      ],
      providerDefinitions: [],
      providersLoading: false,
      model: "",
      modes: [],
      mode: "",
      efforts: [],
      effort: "",
      chosen: { model: false, modeId: false, thinkingOptionId: false },
      chooseModel: (id) => picks.push(["model", id]),
      chooseProviderModel: (provider, id) => {
        picks.push([provider, id]);
        return true;
      },
      chooseMode: () => {},
      chooseEffort: () => {},
      ...fields,
    };
  }

  test("show the agent's default model until one is chosen, and save model, mode and option picks", async () => {
    const { toast } = recordingToast();
    const { settings, saved } = savings(toast);
    const optionPicks: unknown[] = [];
    const controls = draft({
      model: "claude-sonnet",
      modes: claudeEntry.modes ?? [],
      mode: "default",
      optionControls: {
        controls: [
          {
            type: "toggle",
            key: "fast_mode",
            label: "Fast",
            tooltip: "Toggle fast mode",
            icon: "zap",
          },
        ],
        options: { fast_mode: false },
        setOption: (key, value) => {
          optionPicks.push([key, value]);
        },
      },
    });
    mountView(
      () =>
        withSettings(settings, () => (
          <DraftAgentControls draft={() => controls} host={host(toast)} />
        )),
      {},
    );
    await frames();
    expect(button(/^모델 선택 · /)?.getAttribute("aria-label")).toBe("모델 선택 · 기본값 · Sonnet");
    button(/^모델 선택 · /)?.click();
    await frames();
    document.querySelector<HTMLElement>('[data-testid="model-row-claude-claude-opus"]')?.click();
    await frames();
    expect(controls.picks).toEqual([["claude", "claude-opus"]]);

    button(/^권한 모드 · /)?.click();
    await frames();
    option("계획 모드")?.click();
    await frames();

    button("빠른 모드 전환")?.click();
    await frames();
    expect(optionPicks).toEqual([["fast_mode", true]]);

    expect(saved).toEqual([
      { provider: "claude", choices: { model: "claude-opus" } },
      { provider: "claude", choices: { modeId: "plan" } },
      { provider: "claude", choices: { options: { fast_mode: true } } },
    ]);
  });

  test("search every provider's models, and offer to look again for a provider that failed", async () => {
    const { toast } = recordingToast();
    const retried: string[] = [];
    const controls = draft({ refreshProvider: (provider) => retried.push(provider) });
    mountView(
      () =>
        withSettings(null, () => <DraftAgentControls draft={() => controls} host={host(toast)} />),
      {},
    );
    await frames();
    button(/^모델 선택 · /)?.click();
    await frames();
    const field = document.querySelector<HTMLInputElement>(
      '[data-testid="model-search-all-input"]',
    );
    if (!field) throw new Error("no search field");
    field.value = "every";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await frames();
    expect(
      document.querySelector('[data-testid="model-row-claude-claude-sonnet"]')?.textContent,
    ).toContain("claude · Everyday");
    field.value = "qqq";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await frames();
    expect(document.querySelector('[data-testid="model-search-empty"]')?.textContent).toContain(
      "“qqq”에 해당하는 모델이 없습니다",
    );
    field.value = "";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await frames();
    document.querySelector<HTMLElement>('[data-testid="model-provider-codex"]')?.click();
    await frames();
    expect(document.body.textContent).toContain("로그인이 필요합니다");
    [...document.querySelectorAll("button")].find((b) => b.textContent === "다시 시도")?.click();
    expect(retried).toEqual(["codex"]);
  });
});

describe("saving choices into the agent's settings", () => {
  test("tells when the agent keeps a choice for this session only", async () => {
    const { toast, shown } = recordingToast();
    const { settings, saved } = savings(toast, {
      saved: [],
      sessionOnly: [{ setting: "modeId", reason: "no-mechanism" }] as never,
    });
    settings.save("codex", { modeId: "full-access" });
    await settle();
    expect(saved).toEqual([{ provider: "codex", choices: { modeId: "full-access" } }]);
    expect(shown).toEqual(["이 에이전트는 이 설정을 저장하지 않아 이 세션에만 적용했습니다"]);
  });

  test("names the settings layer that outranks a save, and a failed save", async () => {
    expect(
      outcomeMessage({
        saved: ["model"],
        sessionOnly: [],
        overridden: [{ by: "project", path: "/workspace/.codex/config.toml" }],
      } as never),
    ).toBe("에이전트 설정에 저장했지만 프로젝트 (/workspace/.codex/config.toml) 설정이 우선합니다");
    expect(
      outcomeMessage({
        saved: ["model"],
        sessionOnly: [],
        overridden: [{ by: "environment", variable: "CLAUDE_MODEL" }],
      } as never),
    ).toContain("CLAUDE_MODEL");
    expect(outcomeMessage({ saved: [], sessionOnly: [], overridden: [] } as never)).toBeNull();

    const { toast, errors } = recordingToast();
    const cause = new Error("read-only");
    const failing = createNativeSettings(async () => {
      throw cause;
    }, toast);
    failing.save("claude", { model: "opus" });
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(cause);
  });

  test("a provider without saveable controls applies choices without saving", async () => {
    const { toast, shown } = recordingToast();
    const { settings, saved } = savings(toast);
    const acpModel: AgentModelDefinition = {
      provider: "copilot",
      id: "copilot-model",
      label: "Copilot Model",
      isDefault: true,
      thinkingOptions: efforts,
      defaultThinkingOptionId: "medium",
    };
    const acpEntry: ProviderSnapshotEntry = {
      provider: "copilot",
      label: "Copilot",
      enabled: true,
      status: "ready",
      supportsNativeSettings: false,
      models: [acpModel],
      modes: [
        { id: "agent", label: "Agent", icon: "ShieldCheck" },
        { id: "plan", label: "Plan", icon: "ShieldPlus" },
      ],
    } as ProviderSnapshotEntry;
    const asked: unknown[] = [];
    const client = clientFixture({
      getProvidersSnapshot: async () => ({ entries: [acpEntry] }) as never,
      setAgentThinkingOption: async (...args: unknown[]) => {
        asked.push(args);
        return null;
      },
      setAgentMode: async (...args: unknown[]) => {
        asked.push(args);
        return null;
      },
    } as never);
    const model = paneModel({
      agent: {
        provider: "copilot",
        model: "copilot-model",
        thinkingOptionId: "medium",
        currentModeId: "agent",
        availableModes: acpEntry.modes ?? [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
          supportsRewindConversation: false,
          supportsRewindFiles: false,
          supportsRewindBoth: false,
          supportsNativeSettings: false,
        },
        controls: [],
        options: {},
      },
      features: { providersSnapshot: true },
      client,
    });
    mountView(
      () =>
        withSettings(settings, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();

    // Effort and mode apply quietly without saving or toasting.
    button(/^추론 강도 · /)?.click();
    await frames();
    option("높음")?.click();
    await frames();
    button(/^권한 모드 · /)?.click();
    await frames();
    option("Plan")?.click();
    await frames();
    expect(asked).toEqual([
      ["fixture-pane", "high"],
      ["fixture-pane", "plan"],
    ]);
    expect(saved).toEqual([]);
    expect(shown).toEqual([]);
  });

  test("an ACP provider without native settings still saves Auto Accept", async () => {
    const { toast, shown } = recordingToast();
    const { settings, saved } = savings(toast, { saved: ["option:auto_accept"] });
    const acpEntry: ProviderSnapshotEntry = {
      provider: "copilot",
      label: "Copilot",
      enabled: true,
      status: "ready",
      supportsNativeSettings: false,
      models: [{ provider: "copilot", id: "copilot-auto", label: "Copilot Auto", isDefault: true }],
      modes: [
        { id: "agent", label: "Agent", icon: "ShieldCheck" },
        { id: "plan", label: "Plan", icon: "ShieldPlus" },
      ],
    } as ProviderSnapshotEntry;
    const applied: unknown[] = [];
    const client = clientFixture({
      getProvidersSnapshot: async () => ({ entries: [acpEntry] }) as never,
      setAgentMode: async (_agent: string, modeId: string) => {
        applied.push(["mode", modeId]);
        return null;
      },
      setAgentOptions: async (_agent: string, patch: unknown) => {
        applied.push(["options", patch]);
      },
    } as never);
    const model = paneModel({
      agent: {
        provider: "copilot",
        model: "copilot-auto",
        currentModeId: "agent",
        availableModes: acpEntry.modes ?? [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
          supportsRewindConversation: false,
          supportsRewindFiles: false,
          supportsRewindBoth: false,
          supportsNativeSettings: false,
        },
        controls: [{ type: "toggle", key: "auto_accept", label: "Auto Accept" }],
        options: { auto_accept: false },
      },
      features: { providersSnapshot: true },
      client,
    });
    mountView(
      () =>
        withSettings(settings, () => (
          <AgentControls
            model={model}
            agentId="fixture-pane"
            compactComposer={() => false}
            host={host(toast)}
          />
        )),
      {},
    );
    await frames();

    // Mode still skips saving quietly.
    button(/^권한 모드 · /)?.click();
    await frames();
    option("Plan")?.click();
    await frames();
    expect(applied).toEqual([["mode", "plan"]]);
    expect(saved).toEqual([]);
    expect(shown).toEqual([]);

    // Auto Accept saves to the Host provider config by default.
    button("Auto Accept")?.click();
    await frames();
    expect(applied).toEqual([
      ["mode", "plan"],
      ["options", { auto_accept: true }],
    ]);
    expect(saved).toEqual([{ provider: "copilot", choices: { options: { auto_accept: true } } }]);
    expect(shown).toEqual(["에이전트 설정에 저장했습니다"]);
  });
});
