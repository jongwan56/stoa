import {
  chosenDraftOptions,
  controlsRequest,
  createDraftOptions,
  shownDraftOptions,
} from "@stoa/agent-core/draft-options";
import type { AgentOptionControl } from "@stoa/agent-protocol/agent-types";
import { expect, test } from "vitest";
import { isControlOn } from "./option-controls";

const speed = {
  type: "select",
  key: "service_tier",
  label: "Speed",
  defaultValue: "normal",
  choices: [
    { value: "normal", label: "Normal" },
    { value: "priority", label: "Priority" },
  ],
} satisfies AgentOptionControl;
const fast = { type: "toggle", key: "fast_mode", label: "Fast" } satisfies AgentOptionControl;
const cwd = "/work/notes";

test("a saved option can have a different outward value after the Host resolves it", () => {
  const draft = createDraftOptions({ provider: "codex", opened: { service_tier: "fast" } });
  const address = { provider: "codex", requestKey: "restore" };
  draft.applyAnswer({ ...address, controls: [speed], options: { service_tier: "priority" } });
  const visible = shownDraftOptions(draft.state(), address);
  expect(visible?.options).toEqual({ service_tier: "priority" });
  expect(visible && isControlOn(speed, visible.options)).toBe(true);
  expect(chosenDraftOptions(draft.state())).toEqual({ service_tier: "fast" });
});

test("a provider switch clears the old choices and rejects replies for the previous form", () => {
  const draft = createDraftOptions({
    provider: "claude",
    opened: { native_preference: "always-ask" },
  });
  const old = {
    provider: "claude",
    requestKey: "former",
    controls: [fast],
    options: { fast_mode: false },
  };
  draft.applyAnswer(old);
  draft.setOption("fast_mode", true);
  expect(controlsRequest(draft.state(), { cwd, provider: "claude" })?.providerOptions).toEqual({
    native_preference: "always-ask",
    fast_mode: true,
  });
  expect(controlsRequest(draft.state(), { cwd, provider: "copilot" })).toBeNull();
  expect(
    shownDraftOptions(draft.state(), { provider: "copilot", requestKey: "former" }),
  ).toBeUndefined();

  draft.observeProvider("copilot");
  draft.applyAnswer(old);
  const current = draft.state();
  expect(current.answer).toBeNull();
  expect(current.shown.size).toBe(0);
  expect(chosenDraftOptions(current)).toBeUndefined();
  expect(controlsRequest(current, { cwd, provider: "copilot" })).toEqual({
    cwd,
    provider: "copilot",
  });
});

test("a model can temporarily hide its option without losing the user's stored preference", () => {
  const provider = "claude";
  const draft = createDraftOptions({ provider, opened: { sandbox_mode: "read-only" } });
  const receive = (requestKey: string, offered: boolean) =>
    draft.applyAnswer({
      provider,
      requestKey,
      controls: offered ? [fast] : [],
      options: offered ? { fast_mode: false } : {},
    });
  receive("opus", true);
  draft.setOption("fast_mode", true);
  draft.setOption("token_budget", 20);
  const all = { sandbox_mode: "read-only", token_budget: 20, fast_mode: true };
  expect(chosenDraftOptions(draft.state())).toEqual(all);
  expect(
    shownDraftOptions(draft.state(), { provider, requestKey: "pending" })?.options,
  ).toMatchObject({
    fast_mode: true,
  });

  receive("haiku", false);
  expect(chosenDraftOptions(draft.state())).toEqual({
    sandbox_mode: "read-only",
    token_budget: 20,
  });
  receive("returned-to-opus", true);
  expect(chosenDraftOptions(draft.state())).toEqual(all);
});

test("a draft can receive a seed before the user picks its first provider", () => {
  const draft = createDraftOptions({ provider: null, opened: { web_search: true } });
  draft.observeProvider("codex");
  expect(chosenDraftOptions(draft.state())).toEqual({ web_search: true });
});
