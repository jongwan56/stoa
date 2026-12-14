import type { StreamItem, ThoughtItem, ToolCallItem } from "@stoa/agent-core/transcript";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { describe, expect, test } from "vitest";
import { foldedRunLabel } from "./overview/label";
import { foldRows, foldSettledRuns, type ToolDetailLevel } from "./projection";

let clock = Date.UTC(2026, 10, 20, 9);
const time = () => new Date(++clock);
const answer = (id: string) =>
  ({ kind: "assistant_message", id, text: id, timestamp: time() }) as const;
const command = (command: string): ToolCallDetail => ({ type: "shell", command });
const read = (filePath: string): ToolCallDetail => ({ type: "read", filePath });
const edit = (filePath: string): ToolCallDetail => ({ type: "edit", filePath });
const fetch = (url: string): ToolCallDetail => ({ type: "fetch", url });
const opaque = { type: "unknown", input: null, output: null } as const;

function tool(
  id: string,
  detail: ToolCallDetail,
  meta: { name?: string; running?: boolean; failed?: boolean; turnId?: string } = {},
): ToolCallItem {
  const row = {
    id,
    kind: "tool_call",
    timestamp: time(),
    ...(meta.turnId ? { turnId: meta.turnId } : {}),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: meta.name ?? detail.type,
        detail,
        status: meta.running ? "running" : meta.failed ? "failed" : "completed",
        error: meta.failed ? "failed" : null,
      },
    },
  } satisfies ToolCallItem;
  return row;
}
const shell = (id: string, running = false, turnId?: string) =>
  tool(id, command("cargo check"), { running, turnId });
function thinking(id: string, status: "loading" | "ready", turnId?: string): ThoughtItem {
  return { id, turnId, kind: "thought", text: "Checking", timestamp: time(), status };
}

function history(
  tail: StreamItem[] = [],
  options: { level?: ToolDetailLevel; expand?: boolean } = {},
) {
  const { level = "overview", expand = false } = options;
  const prepared = foldSettledRuns(level, tail, expand);
  return {
    prepared,
    view: (head: StreamItem[] = [], running = false) =>
      foldRows({
        level,
        tail,
        head,
        settled: prepared,
        isTurnActive: running,
      }),
  };
}
const ids = (rows: StreamItem[]) => rows.map(({ id }) => id);

describe("native transcript row boundaries", () => {
  test.each(["detailed", "overview"] as const)(
    "permissions own the pending plan in %s view",
    (level) => {
      const detail = { type: "plan", text: "Run the checks" } as const;
      const question = {
        kind: "user_message",
        id: "followup",
        text: "Which tests?",
        timestamp: time(),
      } as const;
      const pending = tool("plan", detail, { name: "ExitPlanMode", running: true });
      const waiting = tool("plan", detail, { name: "plan_approval", running: true });
      const resolved = tool("plan", detail, { name: "plan_approval" });
      const stored = [pending, question];
      expect(history(stored, { level }).view().tail).toEqual([question]);
      expect(history([waiting, question], { level }).view().tail).toEqual([question]);
      expect(stored).toEqual([pending, question]);
      expect(history([resolved, question], { level }).view().tail).toEqual([resolved, question]);
    },
  );

  test("detailed mode preserves both segment identities", () => {
    const retained = [shell("past")];
    const live = [shell("present")];
    const layout = history(retained, { level: "detailed" });
    const view = layout.view(live);
    expect(layout.prepared).toBeNull();
    expect(view.tail).toBe(retained);
    expect(view.head).toBe(live);
    expect(view.groupsByHostId.size).toBe(0);
  });

  test("lone work, plans, spoken messages and heartbeat triggers retain standalone rows", () => {
    const heartbeat = tool(
      "start",
      { type: "plain_text", text: "scheduled check" },
      { name: "heartbeat" },
    );
    const probe = shell("check");
    const plan = tool("show-plan", { type: "plan", text: "Update docs" });
    const spoken = tool("voice", { ...opaque, input: "Ready" }, { name: "speak" });
    const tail = [heartbeat, probe];
    const head = [plan, spoken];
    const view = history(tail).view(head);
    expect(view.tail).toEqual(tail);
    expect(view.head).toEqual(head);
    expect(view.groupsByHostId.size).toBe(0);
  });

  test("a provider turn id makes a boundary even between consecutive tools", () => {
    const view = history([shell("a", false, "turn-a"), shell("b", false, "turn-b")]).view();
    expect(ids(view.tail)).toEqual(["a", "b"]);
    expect(view.groupsByHostId.size).toBe(0);
  });

  test("a thought remains its own row until another eligible item joins the group", () => {
    const reason = thinking("reason", "ready");
    const view = history([reason]).view();
    expect(view.tail).toEqual([reason]);
    expect(view.groupsByHostId.size).toBe(0);

    const check = shell("check");
    const grouped = history([reason, check]).view();
    expect(ids(grouped.tail)).toEqual([reason.id]);
    expect(grouped.groupsByHostId.get(reason.id)?.run.calls).toEqual([reason, check]);
  });
});

describe("updates to a native work run", () => {
  test.each([true, false])(
    "a lone tool can become an overview row (first tool running: %s)",
    (running) => {
      const first = shell("probe", running);
      const second = tool("read", read("/repo/src/lib.rs"));
      const view = history();
      const initial = view.view([first], true);
      expect(initial.head).toEqual([first]);
      expect(initial.groupsByHostId.size).toBe(0);
      const next = view.view([first, second], true);
      expect(next.head).toMatchObject([{ id: first.id, timestamp: second.timestamp }]);
      expect(next.groupsByHostId.get(first.id)).toMatchObject({
        run: { calls: [first, second], latest: second, isSealed: false },
        running: running ? first : undefined,
      });
    },
  );

  test("the active run advances its latest call and seals at an answer or a completed turn", () => {
    const calls = [
      shell("check"),
      tool("read-a", read("/repo/a.rs")),
      tool("read-b", read("/repo/b.rs")),
    ];
    const current = tool("edit-a", edit("/repo/a.rs"));
    const transcript = history();
    for (const [rows, active, sealed] of [
      [calls, true, false],
      [[...calls, current], true, false],
      [[...calls, current, answer("done")], true, true],
      [[...calls, current], false, true],
    ] as const) {
      const group = transcript.view([...rows], active).groupsByHostId.get("check");
      const last = rows.filter((row) => row.kind === "tool_call").at(-1);
      expect(group?.run).toMatchObject({ id: "check", latest: last, isSealed: sealed });
      expect(group?.summary).toMatchObject({
        commandCount: 1,
        readFileCount: 2,
        editedFileCount: rows.includes(current) ? 1 : 0,
      });
    }
  });

  test("shows the latest running call's own label and keeps the failure count when it settles", () => {
    const failed = tool("failed", command("cargo test"), { failed: true });
    const running = shell("checking", true);
    const readLater = tool("read", read("/repo/src/lib.rs"));
    const view = history();
    const active = view.view([failed, running, readLater], true).groupsByHostId.get("failed");
    const settled = view
      .view([failed, shell("checking"), readLater], false)
      .groupsByHostId.get("failed");
    if (!active || !settled) throw new Error("Expected folded runs");
    expect(foldedRunLabel(active, "/repo")).toEqual({
      label: "Shell",
      secondaryLabel: "cargo check",
      failureLabel: "실패 1",
    });
    expect(foldedRunLabel(settled, "/repo")).toEqual({
      label: "셸 명령 2개 실행 그리고 파일 1개 읽음",
      failureLabel: "실패 1",
    });
  });

  test.each([true, false])(
    "an inactive timeline derives the final group from tool state (pending: %s)",
    (pending) => {
      const last = shell("last", pending);
      const past = [shell("begin", pending), last];
      const view = history(past).view();
      expect(view.head).toEqual([]);
      expect(view.tail).toMatchObject([{ id: "begin", timestamp: last.timestamp }]);
      expect(view.groupsByHostId.get("begin")).toMatchObject({
        run: { latest: last, isSealed: !pending },
        running: pending ? last : undefined,
        summary: { commandCount: 2 },
      });
    },
  );

  test.each([1, 2])(
    "new live calls extend the retained group without replacing its row (%s prior calls)",
    (count) => {
      const past = Array.from({ length: count }, (_, i) => shell(`saved-${i}`));
      const tail = [answer("earlier"), ...past];
      const live = [
        tool("show", read("/repo/test.rs")),
        tool("fix", edit("/repo/test.rs"), { running: true }),
      ];
      const saved = history(tail);
      const before = saved.view([], true);
      const updated = saved.view(live, true);
      expect(updated.tail).toBe(before.tail);
      expect(updated.head).toEqual([]);
      expect(updated.tail).toMatchObject([
        tail[0],
        { id: "saved-0", timestamp: past.at(-1)?.timestamp },
      ]);
      const row = updated.groupsByHostId.get("saved-0");
      expect(row?.run).toMatchObject({
        calls: [...past, ...live],
        latest: live[1],
        isSealed: false,
      });
      expect(updated.historyGroupUpdatesByHostId.get("saved-0")).toBe(row);
      if (count === 1) {
        expect(before.tail).toBe(tail);
        expect(before.groupsByHostId.size).toBe(0);
      }
    },
  );

  test("independent live runs leave settled history references untouched", () => {
    const old = [shell("old"), shell("final"), answer("boundary")];
    const saved = history(old);
    const model = saved.prepared?.grouped;
    const live = [tool("one", read("/repo/a.rs")), tool("two", read("/repo/b.rs"))];
    const first = saved.view(live.slice(0, 1), true);
    const second = saved.view(live, true);
    for (const view of [first, second]) {
      expect(view.tail).toBe(model?.tail);
      expect(view.groupsByHostId.get("old")).toBe(model?.groupsByHostId.get("old"));
      expect(view.historyGroupUpdatesByHostId.size).toBe(0);
    }
    expect(model?.tail).toMatchObject([{ id: "old", timestamp: old[1]?.timestamp }, old[2]]);
    expect(second.historyGroupUpdatesByHostId).toBe(first.historyGroupUpdatesByHostId);
    expect(second.groupsByHostId.get("one")?.run.calls).toEqual(live);
  });

  test("extra answer tokens never revise the retained tool group", () => {
    const saved = history([answer("before"), shell("check"), tool("read", read("/repo/a.rs"))]);
    const stable = saved.prepared?.grouped;
    const first = saved.view([answer("answer")], true);
    const next = saved.view([{ ...answer("answer"), text: "answer grows" }], true);
    for (const view of [first, next]) {
      expect(view.tail).toBe(stable?.tail);
      expect(view.groupsByHostId).toBe(stable?.groupsByHostId);
      expect(view.historyGroupUpdatesByHostId.size).toBe(0);
    }
    expect(next.historyGroupUpdatesByHostId).toBe(first.historyGroupUpdatesByHostId);
  });

  test.each([false, true])(
    "streaming thought disclosure controls grouping (expanded: %s)",
    (expand) => {
      const probe = shell("probe", false, "same-turn");
      const thought = thinking("reasoning", "loading", "same-turn");
      const view = history([probe], { expand }).view([thought], true);
      expect(view.head).toEqual(expand ? [thought] : []);
      const group = view.groupsByHostId.get("probe");
      if (expand) expect(group).toBeUndefined();
      else
        expect(group).toMatchObject({
          run: { calls: [probe, thought] },
          running: thought,
          summary: { commandCount: 1, otherToolCount: 0, thoughtCount: 1 },
        });
    },
  );
});

describe("counting work in overview", () => {
  test("uses normalized detail, counts unique files and retains each shell invocation", () => {
    const steps = [
      command("cargo test"),
      command("cargo check"),
      edit("/repo/a.rs"),
      edit("/repo/a.rs"),
      { type: "write", filePath: "/repo/b.rs" },
      read("/repo/a.rs"),
      read("C:\\repo\\b.rs"),
      fetch("https://example.test"),
      fetch("not an address"),
      { type: "search", query: "source", toolName: "web_search" },
    ] satisfies ToolCallDetail[];
    const calls = steps.map((detail, i) =>
      tool(String(i), detail, { failed: detail.type === "search" }),
    );
    const summary = history().view(calls).groupsByHostId.get("0");
    expect(summary).toEqual({
      run: expect.any(Object),
      running: undefined,
      summary: {
        commandCount: 2,
        editedFileCount: 2,
        readFileCount: 2,
        otherToolCount: 2,
        searchCount: 1,
        thoughtCount: 0,
        failedCallCount: 1,
      },
    });
  });

  test("only explicit search-like operation names add to the search total", () => {
    const names = [
      "brave_web_search",
      "context.llm_context",
      "mcp__exa__web_search",
      "custom.list_agents",
      "mcp__custom__list_worktrees",
      "custom_list_providers",
    ];
    const calls = names.map((name, i) => tool(String(i), opaque, { name }));
    expect(history().view(calls).groupsByHostId.get("0")?.summary).toMatchObject({
      searchCount: 3,
      otherToolCount: 3,
    });
  });
});
