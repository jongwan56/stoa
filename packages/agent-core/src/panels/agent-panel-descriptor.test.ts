import { agentStateBucket, ownTitle } from "@stoa/agent-core/pane-descriptor";
import { agentFixture } from "@stoa/agent-core/pane-fixtures";
import { expect, test } from "vitest";

test("an agent is named by the title it gave itself", () => {
  expect(ownTitle("  Review the release  ")).toBe("Review the release");
});

test.each([null, undefined, "", " ", "New agent", "  NEW AGENT "])(
  "an agent without a title of its own stays unnamed (%j)",
  (title) => expect(ownTitle(title)).toBeNull(),
);

test.each([
  ["idle and read", {}, false, "done"],
  ["in a turn", {}, true, "running"],
  ["running", { status: "running" }, false, "running"],
  ["finished unread", { requiresAttention: true, attentionReason: "finished" }, false, "attention"],
  ["failed", { requiresAttention: true, attentionReason: "error" }, false, "failed"],
  [
    "waiting for an answer",
    { requiresAttention: true, attentionReason: "permission" },
    false,
    "needs_input",
  ],
  [
    "working in the background",
    { status: "error", backgroundWork: { count: 1 } },
    false,
    "running",
  ],
] as const)("an agent %s shows as %4$s", (_case, fields, turnActive, state) => {
  expect(agentStateBucket(agentFixture({ status: "idle", ...fields } as never), turnActive)).toBe(
    state,
  );
});

test("an agent the Pane has not heard of shows no state", () => {
  expect(agentStateBucket(undefined, true)).toBeNull();
});
