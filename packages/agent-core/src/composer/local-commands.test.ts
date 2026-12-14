import {
  draftSetupOf,
  LOCAL_COMMANDS,
  localCommandFor,
  localCommandsFor,
} from "@stoa/agent-core/local-commands";
import { expect, test } from "vitest";

const typed = (text: string, hasAttachments = false) => localCommandFor({ text, hasAttachments });

test("/exit, /quit and /q archive the agent; /clear and /new replace it with a draft", () => {
  expect(LOCAL_COMMANDS.map((command) => command.name)).toEqual(["exit", "clear"]);
  const archive = typed("/exit");
  const replace = typed("/clear");
  expect(archive).toMatchObject({ kind: "archive", aliases: ["quit", "q"] });
  expect(replace).toMatchObject({ kind: "new-draft", aliases: ["new"] });
  for (const text of ["/quit", " /q ", "\t/exit\n"]) expect(typed(text)).toBe(archive);
  expect(typed("  /new  ")).toBe(replace);
});

test("Claude Code's /clear, /new and /reset are its own; /exit stays Stoa's", () => {
  expect(localCommandsFor("claude").map((command) => command.name)).toEqual(["exit"]);
  for (const text of ["/clear", "/new", "/reset"])
    expect(localCommandFor({ text, hasAttachments: false, provider: "claude" })).toBeNull();
  expect(
    localCommandFor({ text: "/exit", hasAttachments: false, provider: "claude" }),
  ).toMatchObject({ kind: "archive" });
  expect(
    localCommandFor({ text: "/clear", hasAttachments: false, provider: "codex" }),
  ).toMatchObject({ kind: "new-draft" });
});

test.each([
  ["/exit quickly", false],
  ["/new report", false],
  ["/compact", false],
  ["Please review /clear", false],
  ["/q", true],
])("%j (attachments: %s) goes to the agent as written", (text, hasAttachments) => {
  expect(typed(text, hasAttachments)).toBeNull();
});

const runtime = {
  provider: "claude",
  sessionId: "kept-session",
  modeId: "acceptEdits",
  model: "sonnet",
  thinkingOptionId: "low",
} as const;
const agent = {
  provider: runtime.provider,
  cwd: "/work/checkout",
  currentModeId: "plan",
  model: "opus",
  thinkingOptionId: "max",
  options: { fast_mode: true },
  runtimeInfo: runtime,
};

test("the new draft keeps the agent's checkout, choices and a copy of its options", () => {
  const setup = draftSetupOf(agent);
  expect(setup).toEqual({
    cwd: "/work/checkout",
    provider: "claude",
    modeId: "plan",
    model: "opus",
    thinkingOptionId: "max",
    providerOptions: { fast_mode: true },
  });
  expect(setup.providerOptions).not.toBe(agent.options);
});

test("what the session left unset comes from the runtime", () => {
  const setup = draftSetupOf({
    ...agent,
    currentModeId: null,
    model: null,
    thinkingOptionId: null,
  });
  expect([setup.modeId, setup.model, setup.thinkingOptionId]).toEqual([
    runtime.modeId,
    runtime.model,
    runtime.thinkingOptionId,
  ]);
});
