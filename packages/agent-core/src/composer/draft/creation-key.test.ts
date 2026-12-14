import { draftCreationKey } from "@stoa/agent-core/draft-request-id";
import { expect, test } from "vitest";

const draft = {
  workspaceId: "notes",
  clientMessageId: "first-message",
  initialPrompt: "Organize the release notes",
  config: { provider: "claude", cwd: "/work/notes", model: "sonnet" },
};
const key = (input = draft, pane = "draft-pane") => draftCreationKey(pane, input);

test("the retry key belongs to the same prompt and Pane regardless of object key order", () => {
  const reordered = {
    initialPrompt: draft.initialPrompt,
    clientMessageId: draft.clientMessageId,
    config: { model: "sonnet", provider: "claude", cwd: "/work/notes" },
    workspaceId: "notes",
  };
  expect(key(reordered)).toBe(key());
  expect(key(draft, "another-draft-pane")).not.toBe(key());
});

test.each([
  { ...draft, initialPrompt: "Write the changelog first" },
  { ...draft, config: { ...draft.config, model: "opus" } },
])("changes to the native startup request take a new retry key", (next) => {
  expect(key(next)).not.toBe(key());
  expect(key(next)).toMatch(/^draft-pane:/);
});
