import {
  type ModelsByProvider,
  type OpenedAgentSettings,
  openAgentForm,
} from "@stoa/agent-core/draft-provider";
import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import type { AgentModelDefinition } from "@stoa/agent-protocol/agent-types";
import { effect, root } from "@stoa/view/reactive";
import { expect, test } from "vitest";

const efforts = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
];
const model = (id: string, more: Partial<AgentModelDefinition> = {}) =>
  ({ provider: "codex", id, label: id, ...more }) as AgentModelDefinition;
const codexModels = [
  model("mini"),
  model("big", {
    isDefault: true,
    aliases: ["latest"],
    thinkingOptions: efforts,
    defaultThinkingOptionId: "high",
  }),
];
const claudeModels = [model("sonnet", { provider: "claude", isDefault: true })];
const provider = (id: string, defaultModeId: string | null): ProviderPresentation => ({
  id,
  label: id,
  description: "",
  defaultModeId,
  modes: [
    { id: "ask", label: "Ask" },
    { id: "auto", label: "Auto" },
  ] as ProviderPresentation["modes"],
});
const providers = new Map([
  ["codex", provider("codex", "auto")],
  ["claude", provider("claude", "missing")],
]);
const models: ModelsByProvider = new Map([
  ["codex", codexModels],
  ["claude", claudeModels],
]);

function open(initialValues?: OpenedAgentSettings) {
  const form = openAgentForm(() => ({
    selectableProviders: providers,
    models: new Map([
      ["codex", codexModels],
      ["claude", claudeModels],
    ]),
  }));
  const refresh = (seed = initialValues, providerModels = models) =>
    form.refresh({
      serverId: "studio",
      visible: true,
      hasSnapshot: true,
      initialValues: seed,
      providerModels,
      providers,
    });
  return { form, refresh, fields: () => form.peek().form };
}

test("waits for the Host's providers, then follows what the draft opened with", () => {
  const { form, refresh, fields } = open({
    provider: "codex",
    model: "latest",
    thinkingOptionId: "nope",
  });
  form.refresh({
    serverId: "studio",
    visible: true,
    hasSnapshot: false,
    initialValues: undefined,
    providerModels: models,
    providers,
  });
  expect(form.peek().pending).toBe(true);
  refresh();
  expect(form.peek().pending).toBe(false);
  // An alias names the model; an effort the model lacks falls back to its default.
  expect(fields()).toEqual({
    provider: "codex",
    model: "big",
    modeId: "auto",
    thinkingOptionId: "high",
  });
});

test("the word default and a model still loading are kept until the list arrives", () => {
  const { refresh, fields } = open({
    provider: "codex",
    model: "default",
    thinkingOptionId: "low",
  });
  refresh(undefined, new Map([["codex", null]]));
  expect(fields()).toMatchObject({ model: "default", thinkingOptionId: "low" });
  const again = open({ provider: "codex", model: "default" });
  again.refresh();
  expect(again.fields()).toMatchObject({ model: "big", thinkingOptionId: "high" });
});

test("a provider's default mode it does not list falls back to its first mode", () => {
  const { refresh, fields } = open({ provider: "claude" });
  refresh();
  expect(fields()).toEqual({ provider: "claude", model: "", modeId: "ask", thinkingOptionId: "" });
});

test("what the person picks survives a refresh; new opening values start over", () => {
  const { form, refresh, fields } = open({ provider: "codex" });
  refresh();
  form.setMode("ask");
  form.setThinking("low");
  refresh();
  expect(fields()).toMatchObject({ modeId: "ask", thinkingOptionId: "low" });
  refresh({ provider: "claude" });
  expect(fields()).toMatchObject({ provider: "claude", modeId: "ask" });
  expect(Object.values(form.peek().userModified)).toEqual([false, false, false, false]);
});

test("picking a model keeps the effort only for the same model", () => {
  const { form, refresh, fields } = open({ provider: "codex", thinkingOptionId: "low" });
  refresh();
  expect(fields()).toMatchObject({ model: "", thinkingOptionId: "" });
  form.setModel("big");
  expect(fields()).toMatchObject({ model: "big", thinkingOptionId: "high" });
  form.setThinking("low");
  form.setModel("latest");
  expect(fields()).toMatchObject({ model: "big", thinkingOptionId: "low" });
  // A model the list lacks becomes the default one, here the same model.
  form.setModel("gone");
  expect(fields()).toMatchObject({ model: "big", thinkingOptionId: "low" });
  form.setModel("mini");
  expect(fields()).toMatchObject({ model: "mini", thinkingOptionId: "" });
});

test("switching provider takes its default mode; the same provider keeps the mode", () => {
  const { form, refresh, fields } = open({ provider: "codex" });
  refresh();
  form.setMode("ask");
  expect(form.setProviderAndModel("codex", "mini")).toBe(true);
  expect(fields()).toEqual({
    provider: "codex",
    model: "mini",
    modeId: "ask",
    thinkingOptionId: "",
  });
  form.setProviderAndModel("claude", "sonnet");
  expect(fields()).toMatchObject({ provider: "claude", model: "sonnet", modeId: "ask" });
  expect(form.setProviderAndModel("gemini", "flash")).toBe(false);
  expect(form.peek().userModified).toMatchObject({ provider: true, model: true, modeId: true });
});

test("readers see each change", () => {
  const { form, refresh } = open({ provider: "codex" });
  const seen: string[] = [];
  const stop = root((dispose) => {
    effect(() => {
      seen.push(form.state().form.modeId);
    });
    return dispose;
  });
  refresh();
  form.setMode("ask");
  stop();
  expect(seen).toEqual(["", "auto", "ask"]);
});
