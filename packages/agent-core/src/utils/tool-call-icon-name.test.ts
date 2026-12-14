import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { expect, test } from "vitest";
import { type ToolCallGlyph, toolCallIcon } from "./tool-call-icon-name";

const raw = { type: "unknown", input: null, output: null } satisfies ToolCallDetail;
test.each([
  { name: "Task", detail: undefined, glyph: "bot" },
  { name: "Task", detail: raw, glyph: "bot" },
  { name: "thinking", detail: raw, glyph: "brain" },
  { name: "WebFetch", detail: { type: "fetch", url: "https://example.com" }, glyph: "globe" },
  { name: "Plan", detail: { type: "plan", text: "Review the notes" }, glyph: "list_todo" },
  {
    name: "request_user_input",
    detail: { type: "plain_text", text: "Which option?", icon: "brain" },
    glyph: "question",
  },
  {
    name: "ask_question",
    detail: { type: "plain_text", text: "Pick scope?", icon: "brain" },
    glyph: "question",
  },
  { name: "skill", detail: { type: "plain_text", label: "Skill result" }, glyph: "wrench" },
  {
    name: "notify",
    detail: { type: "plain_text", label: "Worker done", icon: "sparkles" },
    glyph: "sparkles",
  },
  {
    name: "provider_task",
    detail: {
      type: "sub_agent",
      subAgentType: "Summarize",
      description: "Review notes",
      log: "Opened",
    },
    glyph: "bot",
  },
] satisfies { name: string; detail?: ToolCallDetail; glyph: ToolCallGlyph }[])(
  "the icon for $name uses the reported provider detail and falls back to $glyph",
  ({ name, detail, glyph }) => {
    expect(toolCallIcon(name, detail)).toBe(glyph);
  },
);

test("a native session notification uses the sender glyph", () => {
  expect(
    toolCallIcon("nativeevent", raw, {
      event: "finished",
      sender: { id: "worker-3" },
      text: "Finished checking the report",
    }),
  ).toBe("bot");
});
