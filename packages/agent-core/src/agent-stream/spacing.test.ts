import { summarizeRun } from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";
import { getAssistantMessageSpacing, getGapBetweenStreamItems } from "./spacing";

const base = { timestamp: new Date(130), turnId: "reviewed" };
const prompt: StreamItem = { ...base, kind: "user_message", id: "prompt", text: "Review" };
const answer: StreamItem = { ...base, kind: "assistant_message", id: "summary", text: "All clear" };
const reasoning: StreamItem = {
  ...base,
  kind: "thought",
  id: "thinking",
  text: "Reading the patch",
  status: "ready",
};
const folded: StreamItem = {
  ...base,
  kind: "turn_summary",
  id: "folded",
  hostId: prompt.id,
  expanded: false,
  tools: summarizeRun([]),
};

test("the height above the first response row is independent of its kind", () => {
  const gaps = [answer, reasoning, folded].map((first) => getGapBetweenStreamItems(prompt, first));
  expect(new Set(gaps).size).toBe(1);
  expect(gaps[0]).toBeGreaterThan(0);
  expect(getGapBetweenStreamItems(folded, answer)).toBe(
    getGapBetweenStreamItems(reasoning, answer),
  );
  expect(getGapBetweenStreamItems(reasoning, folded)).toBe(
    getGapBetweenStreamItems(reasoning, reasoning),
  );
});

test("the footer tightens only the end of a response, with adjacent responses still separated", () => {
  const spacing = [false, true].map((hasFooterBelow) =>
    getAssistantMessageSpacing({ item: answer, hasFooterBelow }),
  );
  expect(spacing).toEqual(["default", "compactBottom"]);
  expect(getGapBetweenStreamItems(answer, { ...answer, id: "another-message" })).toBeGreaterThan(0);
});
