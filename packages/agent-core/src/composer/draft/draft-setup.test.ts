import { draftSetup } from "@stoa/agent-core/draft-setup";
import { clientFixture, paneModelFixture } from "@stoa/agent-core/pane-fixtures";
import { paneResources } from "@stoa/agent-core/pane-resources";
import type { ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import { root, signal } from "@stoa/view/reactive";
import { afterEach, expect, test, vi } from "vitest";

// A Host offering one Codex model whose default effort is high, with an Auto mode.
const efforts = [
  { id: "medium", label: "Medium" },
  { id: "high", label: "High", isDefault: true },
];
const codex: ProviderSnapshotEntry = {
  provider: "codex",
  status: "ready",
  enabled: true,
  label: "Codex",
  modes: [{ id: "auto", label: "Auto" }],
  models: [
    {
      provider: "codex",
      id: "gpt-5.4",
      label: "GPT-5.4",
      isDefault: true,
      defaultThinkingOptionId: "high",
      thinkingOptions: efforts,
    },
  ],
} as unknown as ProviderSnapshotEntry;

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  paneResources.clear();
});

// The draft opens with its Pane's provider, as a work Pane's draft does.
function open(directory = " /src ") {
  const listProviderControls = vi.fn(async () => ({
    controls: [{ key: "sandbox", label: "Sandbox", type: "toggle" }],
    options: { sandbox: true },
    error: null,
  }));
  const client = clientFixture({
    getProvidersSnapshot: vi.fn(async () => ({ entries: [codex] })),
    listProviderControls,
  } as never);
  const model = paneModelFixture({ client, features: { providersSnapshot: true } });
  const cwd = signal(directory);
  const setup = root((dispose) => {
    disposers.push(() => {
      dispose();
      model.dispose();
    });
    return draftSetup({
      model,
      directory: cwd,
      initialValues: { provider: "codex" },
      active: () => true,
    });
  });
  return { setup, cwd, listProviderControls };
}

test("a new agent's commands are listed for the Host's default model and effort", async () => {
  const { setup } = open();
  await vi.waitFor(() =>
    expect(setup().commandDraft).toEqual({
      status: "ready",
      config: {
        provider: "codex",
        cwd: "/src",
        modeId: "auto",
        model: "gpt-5.4",
        thinkingOptionId: "high",
      },
    }),
  );
  // Nothing was chosen, so the agent is created with the provider's own defaults.
  expect(setup().chosen).toEqual({ modeId: false, model: false, thinkingOptionId: false });
  // The effort control offers the default model's levels at its default.
  expect(setup().agentControls).toMatchObject({ model: "", efforts, effort: "high" });
});

test("an effort picked in the draft goes to its commands and counts as chosen", async () => {
  const { setup } = open();
  await vi.waitFor(() => expect(setup().isModelLoading).toBe(false));
  setup().agentControls.chooseEffort("medium");
  expect(setup().effectiveThinkingOptionId).toBe("medium");
  expect(setup().chosen.thinkingOptionId).toBe(true);
  expect(setup().commandDraft).toMatchObject({ config: { thinkingOptionId: "medium" } });
});

test("the Host's option controls for the selection are shown, and a changed option is sent", async () => {
  const { setup, listProviderControls } = open();
  await vi.waitFor(() =>
    expect(setup().agentControls.optionControls?.options).toEqual({ sandbox: true }),
  );
  expect(listProviderControls).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "codex", cwd: "/src", model: "gpt-5.4" }),
  );
  setup().agentControls.optionControls?.setOption("sandbox", false);
  expect(setup().providerOptions).toEqual({ sandbox: false });
});

test("a draft without a directory asks for a project before it lists commands", async () => {
  const { setup, cwd } = open("");
  await vi.waitFor(() => expect(setup().selectedProvider).toBe("codex"));
  expect(setup().commandDraft).toEqual({ status: "no-project" });
  cwd.set("/work");
  expect(setup().workingDir).toBe("/work");
});

test("a draft exposes whether its chosen provider supports native settings", async () => {
  const copilot: ProviderSnapshotEntry = {
    ...codex,
    provider: "copilot",
    label: "Copilot",
    supportsNativeSettings: false,
  } as unknown as ProviderSnapshotEntry;
  const client = clientFixture({
    getProvidersSnapshot: vi.fn(async () => ({ entries: [copilot] })),
    listProviderControls: vi.fn(async () => ({ controls: [], options: {}, error: null })),
  } as never);
  const model = paneModelFixture({ client, features: { providersSnapshot: true } });
  const setup = root((dispose) => {
    disposers.push(() => {
      dispose();
      model.dispose();
    });
    return draftSetup({
      model,
      directory: () => "/src",
      initialValues: { provider: "copilot" },
      active: () => true,
    });
  });
  await vi.waitFor(() => expect(setup().agentControls.supportsNativeSettings).toBe(false));
});
