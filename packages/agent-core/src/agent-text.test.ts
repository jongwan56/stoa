import { agentText } from "@stoa/agent-core/agent-text";
import { text } from "@stoa/agent-core/i18n/text";
import { expect, test } from "vitest";

test("a Host sentence reads in the App's language only with every value it needs", () => {
  const kind = "daemon.agent.unsupportedRequest";
  // A value may itself hold what looks like a slot, as a command's name or a path can.
  expect(agentText({ kind, params: { method: "{{review}}" } }, "fallback")).toBe(
    text(kind, { method: "{{review}}" }),
  );
  expect(agentText({ kind, params: { method: "{{review}}" } }, "fallback")).toContain("{{review}}");
  expect(agentText({ kind, params: {} }, "fallback")).toBe("fallback");
});

test("a sentence said by count reads only with a numeric count", () => {
  const host = "daemon.jobs.upgradeWaitsForShellWork";
  expect(agentText({ kind: host, params: { count: "2" } }, "fallback")).toBe(
    text(host, { count: 2 }),
  );
  const lines = "claude.record.readLines";
  expect(agentText({ kind: lines, params: { path: "a.rs", count: 3 } }, "fallback")).toBe(
    text(`agentText.${lines}`, { path: "a.rs", count: 3 }),
  );
  const uncounted: Record<string, string>[] = [{}, { count: "two" }];
  for (const params of uncounted) {
    expect(agentText({ kind: host, params }, "fallback")).toBe("fallback");
    expect(agentText({ kind: lines, params: { path: "a.rs", ...params } }, "fallback")).toBe(
      "fallback",
    );
  }
});
