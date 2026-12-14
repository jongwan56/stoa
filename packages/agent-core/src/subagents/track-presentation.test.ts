import { describe, expect, test } from "vitest";
import type { SubagentRow } from "./select";
import { finishedCount, subagentLine, subagentPill } from "./track-presentation";

const subagent = (id: string, fields: Partial<SubagentRow> = {}): SubagentRow => ({
  id,
  parentAgentId: "lead",
  provider: "claude",
  title: "Explore",
  description: null,
  subtitle: null,
  status: "completed",
  createdAt: new Date(0),
  ...fields,
});

const pill = (...statuses: SubagentRow["status"][]) =>
  subagentPill(statuses.map((status, index) => subagent(`s${index}`, { status })));

describe("the subagents pill", () => {
  test("counts failures, then running work", () => {
    const shown = pill("running", "failed", "completed", "running", "canceled");
    expect(shown.segments).toEqual([
      { bucket: "failed", text: "1개 실패" },
      { bucket: "running", text: "2개 실행 중" },
    ]);
    expect(shown.label).toBe("1개 실패, 2개 실행 중");
  });

  test("with nothing failing or running, counts the subagents", () => {
    expect(pill("completed").segments).toEqual([{ bucket: null, text: "하위 에이전트 1개" }]);
    expect(pill("completed", "canceled").label).toBe("하위 에이전트 2개");
    expect(pill().label).toBe("하위 에이전트 0개");
  });
});

describe("a subagent's line", () => {
  test("names its task over its role, or its role alone", () => {
    expect(subagentLine(subagent("a", { description: "Map the routes" }))).toEqual({
      label: "Map the routes",
      facts: "Explore",
      bucket: "done",
    });
    expect(subagentLine(subagent("b"))).toMatchObject({ label: "Explore", facts: "" });
  });

  test("shows the provider's facts when it gave them", () => {
    const line = subagentLine(
      subagent("c", { description: "Review", subtitle: "Explore · Sonnet 5 · 1.2k 토큰" }),
    );
    expect(line.facts).toBe("Explore · Sonnet 5 · 1.2k 토큰");
  });

  test.each([null, "", "  ", "New Agent"])("waits for a name while its title is %j", (title) => {
    expect(subagentLine(subagent("d", { title })).label).toBe("");
  });

  test.each([
    ["running", "running"],
    ["failed", "failed"],
    ["completed", "done"],
    ["canceled", "done"],
  ] as const)("marks a %s subagent as %s", (status, bucket) => {
    expect(subagentLine(subagent("e", { status })).bucket).toBe(bucket);
  });
});

test("archiving takes the done, failed and canceled subagents", () => {
  const rows = (["completed", "failed", "canceled", "running"] as const).map((status) =>
    subagent(status, { status }),
  );
  expect(finishedCount(rows)).toBe(3);
});
