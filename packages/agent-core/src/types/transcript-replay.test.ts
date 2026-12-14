/**
 * How the rows of a conversation follow from what its Host recorded: one event at a time
 * (`reduceStreamUpdate`) or a whole page of history (`hydrateStreamState`).
 */
import {
  createUserMessage,
  hydrateStreamState,
  isAgentToolCallItem,
  reduceStreamUpdate,
  type StreamItem,
  type TodoListItem,
} from "@stoa/agent-core/transcript";
import { events, fixtureTime, rowIds } from "@stoa/agent-core/transcript-fixtures";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import { describe, expect, test } from "vitest";

type Event = AgentStreamEvent;

/** A page of history, one second apart, each event at its own Host position. */
function replay(list: readonly Event[], cursors = false): StreamItem[] {
  return hydrateStreamState(
    list.map((event, seq) => ({
      event,
      timestamp: fixtureTime(seq),
      ...(cursors ? { timelineCursor: { epoch: "e", seq } } : {}),
    })),
    { source: "canonical" },
  );
}

/** The same events applied one by one to `start`. */
function step(list: readonly Event[], start: StreamItem[] = []): StreamItem[] {
  return list.reduce(
    (rows, event, index) => reduceStreamUpdate(rows, event, fixtureTime(index), { source: "live" }),
    start,
  );
}

const kinds = (list: StreamItem[]) => list.map((row) => row.kind);
const texts = (list: StreamItem[]) =>
  list.map((row) => ("text" in row ? row.text : row.kind === "notification" ? row.message : ""));
const calls = (list: StreamItem[]) => list.filter(isAgentToolCallItem);
const only = (list: StreamItem[]) => {
  const [call, ...rest] = calls(list);
  if (!call || rest.length) throw new Error(`Expected one call, found ${calls(list).length}`);
  return call.payload.data;
};
const lists = (list: StreamItem[]) =>
  list.filter((row): row is TodoListItem => row.kind === "todo_list");

describe("answers", () => {
  test("chunks of one message join into one row, named by the message when it has an id", () => {
    const rows = replay([events.answer("Reading ", "m1"), events.answer("the code", "m1")]);
    expect(rows).toMatchObject([
      { kind: "assistant_message", id: "m1", messageId: "m1", text: "Reading the code" },
    ]);
    expect(texts(replay([events.answer("no "), events.answer("ids")]))).toEqual(["no ids"]);
  });

  test("a different message id starts a new row", () => {
    const rows = replay([events.answer("one", "m1"), events.answer("two", "m2")]);
    expect(rowIds(rows)).toEqual(["m1", "m2"]);
  });

  test("answers in different turns stay separate even without message ids", () => {
    const rows = replay([
      events.answer("started", undefined, { turnId: "prompt" }),
      events.answer("finished", undefined, { turnId: "followup" }),
    ]);
    expect(rows).toMatchObject([
      { kind: "assistant_message", turnId: "prompt", text: "started" },
      { kind: "assistant_message", turnId: "followup", text: "finished" },
    ]);
  });

  test("carriage returns are dropped, and blank text starts nothing but joins a message", () => {
    expect(texts(replay([events.answer("a\r\nb")]))).toEqual(["a\nb"]);
    expect(replay([events.answer("  \n")])).toEqual([]);
    expect(replay([events.answer("")])).toEqual([]);
    expect(texts(replay([events.answer("a"), events.answer("\n\n")]))).toEqual(["a\n\n"]);
  });

  test("a call between chunks of one message splits it into rows with their own ids", () => {
    const rows = replay([
      events.answer("Before", "m1"),
      events.call({ status: "completed" }),
      events.answer("After", "m1"),
      events.call({ callId: "second", status: "completed" }),
      events.answer("Last", "m1"),
    ]);
    expect(kinds(rows)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
    const answers = rows.filter((row) => row.kind === "assistant_message");
    expect(answers.map((row) => row.messageId)).toEqual(["m1", "m1", "m1"]);
    expect(new Set(rowIds(answers)).size).toBe(3);
    expect(answers[0]?.id).toBe("m1");
  });

  test("a live answer continues past a prompt the user sent meanwhile; a recorded one does not", () => {
    const sent = createUserMessage({
      clientMessageId: "c1",
      text: "wait",
      timestamp: fixtureTime(),
    });
    const start = [...step([events.answer("Working", "m1")]), sent];
    const live = reduceStreamUpdate(start, events.answer(" on it", "m1"), fixtureTime(1), {
      source: "live",
    });
    expect(texts(live)).toEqual(["Working on it", "wait"]);
    const recorded = reduceStreamUpdate(start, events.answer(" on it", "m1"), fixtureTime(1), {
      source: "canonical",
    });
    expect(texts(recorded)).toEqual(["Working", "wait", " on it"]);
  });

  test("a row takes the time, turn and Host position of its latest chunk", () => {
    const at = { turnId: "t1" };
    const rows = replay([events.answer("a", "m", at), events.answer("b", "m")], true);
    expect(rows).toMatchObject([
      { timestamp: fixtureTime(1), turnId: "t1", timelineCursor: { epoch: "e", seq: 1 } },
    ]);
  });

  test("replaying the same history twice builds equal rows with ids unique in the page", () => {
    const history = [
      events.answer("same"),
      events.call({ status: "completed" }),
      events.answer("same"),
      events.reasoning("think"),
      events.notice("note"),
      events.notice("note"),
    ];
    const rows = replay(history);
    expect(replay(history)).toEqual(rows);
    expect(new Set(rowIds(rows)).size).toBe(rows.length);
  });
});

describe("reasoning", () => {
  test("streams into one row that stays open until anything else arrives", () => {
    const open = step([events.reasoning("Look "), events.reasoning("closer")]);
    expect(open).toMatchObject([{ kind: "thought", text: "Look closer", status: "loading" }]);
    const closed = step([events.answer("Done")], open);
    expect(closed).toMatchObject([
      { kind: "thought", status: "ready" },
      { kind: "assistant_message" },
    ]);
  });

  test.each<Event>([
    { type: "turn_started", provider: "codex" },
    { type: "turn_completed", provider: "codex" },
    { type: "turn_canceled", provider: "codex", reason: "user" },
    {
      type: "permission_requested",
      provider: "codex",
      request: { id: "r", provider: "codex", name: "Shell", kind: "tool" },
    } as Event,
  ])("a $type event closes open reasoning", (event) => {
    const rows = step([events.reasoning("thinking"), event]);
    expect(rows).toMatchObject([{ kind: "thought", status: "ready" }]);
  });

  test("a page of history ends with its reasoning closed", () => {
    expect(replay([events.reasoning("thinking")])).toMatchObject([{ status: "ready" }]);
  });

  test("reasoning of another turn starts its own row; blank reasoning starts none", () => {
    const rows = step([
      events.reasoning("first", { turnId: "a" }),
      events.reasoning("second", { turnId: "b" }),
      events.reasoning("  "),
    ]);
    expect(texts(rows)).toEqual(["first", "second"]);
  });

  test("a plugin item neither draws a row nor closes reasoning", () => {
    const plugin = events.item({
      type: "plugin",
      id: "p",
      pluginId: "x",
      kind: "card",
      version: 1,
      data: null,
    });
    const before = step([events.reasoning("thinking")]);
    expect(reduceStreamUpdate(before, plugin, fixtureTime(1))).toBe(before);
  });

  test("a call finishing in an older turn closes the current turn's reasoning in place", () => {
    const rows = replay([
      events.call({ callId: "c" }, { turnId: "old" }),
      events.reasoning("next steps", { turnId: "new" }),
      events.call({ callId: "c", status: "completed" }, { turnId: "old" }),
    ]);
    expect(rows.at(-1)).toMatchObject({ kind: "thought", status: "ready", turnId: "new" });
    expect(only(rows).status).toBe("completed");
  });
});

describe("tool calls", () => {
  const shell = (command = "cargo check"): ToolCallDetail => ({ type: "shell", command });

  test("each update of a call lands on its one row, named by turn and call id", () => {
    const at = { turnId: "t/1" };
    const rows = replay([
      events.call({ callId: "c 1", detail: shell() }, at),
      events.call({ callId: "c 1", status: "completed", detail: shell() }, at),
    ]);
    expect(rowIds(rows)).toEqual(["agent_tool_turn:t%2F1/c%201"]);
    expect(rowIds(replay([events.call({ callId: "plain" })]))).toEqual(["agent_tool_plain"]);
  });

  test("the same call id in two turns makes two calls", () => {
    const rows = replay([
      events.call({ callId: "same" }, { turnId: "old" }),
      events.call({ callId: "same" }, { turnId: "new" }),
      events.call({ callId: "same", status: "completed" }, { turnId: "old" }),
      events.call({ callId: "same", status: "failed" }, { turnId: "new" }),
    ]);
    expect(calls(rows).map((row) => [row.turnId, row.payload.data.status])).toEqual([
      ["old", "completed"],
      ["new", "failed"],
    ]);
  });

  test("a finished call never runs again, and a failure stands over any other status", () => {
    const status = (...list: ("running" | "completed" | "failed" | "canceled")[]) =>
      only(replay(list.map((s) => events.call({ status: s })))).status;
    expect(status("running", "completed", "running")).toBe("completed");
    expect(status("completed", "canceled")).toBe("completed");
    expect(status("running", "canceled", "completed")).toBe("canceled");
    expect(status("completed", "failed")).toBe("failed");
    expect(status("failed", "completed")).toBe("failed");
  });

  test("only a failed call keeps an error, and a failure without one says it failed", () => {
    const failed = (error: unknown) =>
      replay([events.call({ status: "running" }), events.call({ status: "failed", error })]);
    expect(only(failed({ message: "exit 2" })).error).toEqual({ message: "exit 2" });
    expect(only(replay([events.call({ status: "failed", error: "boom" })])).error).toBe("boom");
    const unexplained = replay([
      events.call({ status: "running" }),
      events.item({
        type: "tool_call",
        callId: "call",
        name: "shell",
        status: "failed",
        error: undefined,
        detail: { type: "unknown", input: null, output: null },
      }),
    ]);
    expect(only(unexplained).error).toEqual({ message: "Tool call failed" });
    const later = replay([
      events.call({ status: "failed", error: "first" }),
      events.call({ status: "completed" }),
    ]);
    expect(only(later).error).toBe("first");
  });

  test("a typed detail outlasts an untyped update and takes the fields of a typed one", () => {
    const typed: ToolCallDetail = { type: "shell", command: "ls", cwd: "/repo" };
    const untyped: ToolCallDetail = { type: "unknown", input: null, output: { exit: 0 } };
    expect(
      only(replay([events.call({ detail: typed }), events.call({ detail: untyped })])).detail,
    ).toEqual(typed);
    const more = replay([
      events.call({ detail: typed }),
      events.call({ detail: { type: "shell", command: "ls", output: "a\nb" } }),
    ]);
    expect(only(more).detail).toEqual({ ...typed, output: "a\nb" });
    const other: ToolCallDetail = { type: "read", filePath: "a.ts" };
    expect(
      only(replay([events.call({ detail: typed }), events.call({ detail: other })])).detail,
    ).toEqual(other);
  });

  test("an untyped call fills in its input and output and keeps what an update leaves empty", () => {
    const detail = (input: unknown, output: unknown): ToolCallDetail => ({
      type: "unknown",
      input,
      output,
    });
    const rows = replay([
      events.call({ detail: detail({ path: "a.rs" }, null) }),
      events.call({ status: "completed", detail: detail(null, { content: "x" }) }),
      events.call({ detail: detail({}, []) }),
    ]);
    expect(only(rows).detail).toEqual(detail({ path: "a.rs" }, { content: "x" }));
    expect(
      only(
        replay([
          events.call({ detail: detail("a", "b") }),
          events.call({ detail: detail("c", null) }),
        ]),
      ).detail,
    ).toEqual(detail("c", "b"));
  });

  test("an update that changes nothing keeps the rows as they were", () => {
    const call = events.call({ detail: shell(), metadata: { pane: "%2" } });
    const rows = step([call]);
    expect(reduceStreamUpdate(rows, call, fixtureTime(9))).toBe(rows);
    const changed = (fields: Parameters<typeof events.call>[0]) =>
      reduceStreamUpdate(
        rows,
        events.call({ detail: shell(), metadata: { pane: "%2" }, ...fields }),
        fixtureTime(9),
      );
    expect(changed({ status: "completed" })).not.toBe(rows);
    expect(changed({ detail: shell("cargo test") })).not.toBe(rows);
    expect(changed({ metadata: { pane: "%3" } })).not.toBe(rows);
    expect(changed({ name: "bash" })).not.toBe(rows);
    expect(changed({ metadata: { pane: "%2" } })).toBe(rows);
  });

  test("metadata merges key by key, and a call keeps the message that started it", () => {
    const agentMessage = {
      event: "finished",
      sender: { id: "host:worker", title: "Reviewer" },
      text: "Checked",
    } as const;
    const rows = replay([
      events.call({ metadata: { a: 1 }, agentMessage }),
      events.call({ metadata: { b: 2 }, status: "completed" }),
    ]);
    expect(only(rows)).toMatchObject({ metadata: { a: 1, b: 2 }, agentMessage });
  });

  test("a resolved plan replaces the proposal's name in its row, across a prompt", () => {
    const plan = { type: "plan", text: "Ship it" } as const;
    const at = { provider: "claude", turnId: "planning" };
    const rows = replay([
      events.call({ callId: "plan", name: "ExitPlanMode", detail: plan }, at),
      events.user("And rollback", { messageId: "u1" }, at),
      events.call(
        {
          callId: "plan",
          name: "plan_approval",
          status: "completed",
          detail: plan,
          metadata: { approved: true },
        },
        at,
      ),
    ]);
    expect(kinds(rows)).toEqual(["tool_call", "user_message"]);
    expect(only(rows)).toMatchObject({ name: "plan_approval", metadata: { approved: true } });
  });

  test("an update takes the latest time and Host position", () => {
    const at = { turnId: "t" };
    const rows = replay([events.call({}, at), events.call({ status: "completed" }, at)], true);
    expect(rows).toMatchObject([
      { timestamp: fixtureTime(1), turnId: "t", timelineCursor: { epoch: "e", seq: 1 } },
    ]);
  });
});

describe("task lists", () => {
  type Task = {
    id?: string;
    text: string;
    status?: "pending" | "in_progress" | "completed";
    completed?: boolean;
  };
  const list = (tasks: Task[], provider = "codex") =>
    events.todo(
      tasks.map((task) => ({ completed: task.status === "completed", ...task })),
      { provider },
    );
  const activity = (history: Event[]) => lists(replay(history)).map((row) => row.activity);

  test("a first list records its creation with every entry it had", () => {
    const rows = lists(replay([list([{ text: "Sketch" }, { text: "Verify", completed: true }])]));
    expect(rows).toMatchObject([
      {
        activity: { type: "created", count: 2 },
        items: [
          { text: "Sketch", completed: false },
          { text: "Verify", completed: true },
        ],
      },
    ]);
    expect(replay([list([])])).toEqual([]);
  });

  test("each started, finished or added task becomes its own row", () => {
    const a = (status: Task["status"]) => ({ id: "a", text: "Change", status });
    const b = (status: Task["status"]) => ({ id: "b", text: "Verify", status });
    expect(
      activity([
        list([a("pending"), b("pending")]),
        list([a("in_progress"), b("pending")]),
        list([a("completed"), b("in_progress")]),
        list([a("completed"), b("completed"), { id: "c", text: "Ship", status: "pending" }]),
      ]),
    ).toEqual([
      { type: "created", count: 2 },
      { type: "started", task: "Change" },
      { type: "completed", task: "Change" },
      { type: "started", task: "Verify" },
      { type: "completed", task: "Verify" },
      { type: "added", task: "Ship" },
    ]);
  });

  test("entries without ids are known by position and text", () => {
    expect(
      activity([
        list([{ text: "One" }, { text: "Two" }]),
        list([{ text: "One", status: "completed" }, { text: "Changed" }]),
      ]),
    ).toEqual([
      { type: "created", count: 2 },
      { type: "completed", task: "One" },
      { type: "added", task: "Changed" },
    ]);
  });

  test("a list that changes no task's state updates the last row in place", () => {
    const rows = lists(
      replay([
        list([{ id: "a", text: "Draft" }]),
        list([{ id: "a", text: "Draft, reworded", activeForm: "Drafting" } as Task]),
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      activity: { type: "created", count: 1 },
      items: [{ id: "a", text: "Draft, reworded", activeForm: "Drafting" }],
      timestamp: fixtureTime(1),
    });
  });

  test("tasks added right after a list was made, all waiting, join its creation", () => {
    const first = { id: "a", text: "Read", status: "pending" as const };
    const second = { id: "b", text: "Write", status: "pending" as const };
    const rows = lists(replay([list([first], "claude"), list([first, second], "claude")]));
    expect(rows).toMatchObject([
      { activity: { type: "created", count: 2 }, items: [first, second] },
    ]);
  });

  test("each provider keeps its own list", () => {
    expect(activity([list([{ text: "A" }], "codex"), list([{ text: "B" }], "claude")])).toEqual([
      { type: "created", count: 1 },
      { type: "created", count: 1 },
    ]);
  });

  test("Claude's TodoWrite and Codex's plan update become task rows, not calls", () => {
    const input = {
      todos: [
        { content: "Run checks", status: "pending" },
        { content: "Read code", status: "completed" },
      ],
    };
    const rows = replay([
      events.call(
        { name: "TodoWrite", detail: { type: "unknown", input, output: null } },
        { provider: "claude" },
      ),
      events.call({
        callId: "plan",
        name: "update_plan",
        detail: {
          type: "unknown",
          input: { plan: [{ step: "Plan", status: "in_progress" }] },
          output: null,
        },
      }),
    ]);
    expect(calls(rows)).toEqual([]);
    expect(lists(rows).map((row) => row.items.map((item) => [item.text, item.status]))).toEqual([
      [
        ["Run checks", "pending"],
        ["Read code", "completed"],
      ],
      [["Plan", "in_progress"]],
    ]);
  });

  test("a task Claude starts reads as in progress, by its words while in progress", () => {
    const todo = (first: string, second: string) => ({
      todos: [
        { content: "Read code", status: first, activeForm: "Reading code" },
        { content: "Run checks", status: second, activeForm: "Running checks" },
      ],
    });
    const write = (input: object, callId: string) =>
      events.call(
        { callId, name: "TodoWrite", detail: { type: "unknown", input, output: null } },
        { provider: "claude" },
      );
    const rows = lists(
      replay([
        write(todo("pending", "pending"), "a"),
        write(todo("in_progress", "pending"), "b"),
        write(todo("completed", "in_progress"), "c"),
      ]),
    );
    expect(rows.map((row) => row.activity)).toEqual([
      { type: "created", count: 2 },
      { type: "started", task: "Read code" },
      { type: "completed", task: "Read code" },
      { type: "started", task: "Run checks" },
    ]);
    expect(rows.at(-1)?.items[1]).toMatchObject({
      text: "Run checks",
      status: "in_progress",
      activeForm: "Running checks",
      completed: false,
    });
  });

  test.each(["TaskCreate", "TaskUpdate", "TaskList", "TodoWrite", "todo_write"])(
    "Claude's %s bookkeeping draws nothing",
    (name) =>
      expect(replay([events.call({ name, status: "completed" }, { provider: "claude" })])).toEqual(
        [],
      ),
  );

  test("another agent's call named like Claude's bookkeeping is an ordinary call", () => {
    expect(calls(replay([events.call({ name: "TaskCreate" })]))).toHaveLength(1);
  });
});

describe("compaction, notices and what the Pane cannot draw", () => {
  test("a finished compaction completes the one in progress and keeps what it knew", () => {
    const rows = replay([
      events.compaction("loading", { trigger: "auto" }, { turnId: "t" }),
      events.compaction("completed", { preTokens: 900 }),
    ]);
    expect(rows).toMatchObject([
      { kind: "compaction", status: "completed", trigger: "auto", preTokens: 900, turnId: "t" },
    ]);
    expect(rows[0]?.timestamp).toEqual(fixtureTime(0));
    expect(replay([events.compaction("completed", { trigger: "manual" })])).toMatchObject([
      { kind: "compaction", status: "completed", trigger: "manual" },
    ]);
  });

  test("notices keep their level and Markdown; errors are error notices", () => {
    const rows = replay([
      events.notice("Set model to `haiku`", { markdown: true }),
      events.notice("Blocked", { level: "warning" }),
      events.error("Exploded"),
      events.item({ type: "error", message: undefined } as never),
    ]);
    expect(
      rows.map((row) =>
        row.kind === "notification" ? [row.sourceType, row.level, row.message, row.markdown] : null,
      ),
    ).toEqual([
      ["notification", "info", "Set model to `haiku`", true],
      ["notification", "warning", "Blocked", undefined],
      ["error", "error", "Exploded", undefined],
      ["error", "error", "Unknown error", undefined],
    ]);
  });

  test("an unsupported item, or one of a type this Pane does not know, keeps a raw copy", () => {
    const rows = replay([
      events.item({
        type: "unsupported",
        provider: "codex",
        kind: "item/new",
        raw: "{}",
        truncated: true,
      }),
      events.item({ type: "hologram", depth: 3 } as never),
    ]);
    expect(rows).toMatchObject([
      { kind: "unsupported", provider: "codex", itemKind: "item/new", raw: "{}", truncated: true },
      { kind: "unsupported", itemKind: "hologram" },
    ]);
    expect(rows[1]).not.toHaveProperty("truncated");
    expect((rows[1] as { raw: string }).raw).toContain('"depth": 3');
  });

  describe("in the Pane's language", () => {
    test("a notice the Host describes reads in Korean, or as sent when it is not known", () => {
      const rows = replay([
        events.notice("Weekly limit under 10%", {
          level: "warning",
          messageText: {
            kind: "codex.rateLimitWarning",
            params: { remaining: 10, limit: "weekly" },
          },
        }),
        events.notice("Quarterly limit", {
          messageText: {
            kind: "codex.rateLimitWarning",
            params: { remaining: 5, limit: "quarterly" },
          },
        }),
        events.error("Claude failed", {
          messageText: {
            kind: "turnFailed",
            params: { error: "claude.runFailed", code: "1", diagnostic: "stderr tail" },
          },
        }),
        events.error("API Error: 529 overloaded"),
        // The Host's own sentences, named by their full keys in its catalogs.
        events.error("The agent process has ended.", {
          messageText: { kind: "daemon.agent.processEnded" },
        }),
        events.error("This Host doesn't support review requests", {
          messageText: { kind: "daemon.agent.unsupportedRequest", params: { method: "review" } },
        }),
        events.error("A sentence from a newer Host", {
          messageText: { kind: "daemonAgents.notYetKnown" },
        }),
      ]);
      expect(texts(rows)).toEqual([
        "주간 한도가 10% 미만 남았습니다.",
        "Quarterly limit",
        "Claude 실행에 실패했습니다\n\n코드: 1\n\nstderr tail",
        "API Error: 529 overloaded",
        "에이전트 프로세스가 끝났습니다.",
        "이 Host는 review 요청을 지원하지 않습니다",
        "A sentence from a newer Host",
      ]);
    });

    test("a Codex hook's outcome reads in Korean with what the hook said as sent", () => {
      const hook = (outcome: string, detail: string) =>
        events.notice(`Hook ${outcome}`, {
          messageText: { kind: "codex.hook", params: { outcome, detail } },
        });
      const rows = replay([
        hook("failed", "exit 2\nstderr"),
        hook("completed", ""),
        hook("message", "Remember the tests"),
        events.notice(">> Code review started: current changes <<", {
          messageText: { kind: "codex.reviewStarted", params: { review: "current changes" } },
        }),
      ]);
      expect(texts(rows)).toEqual([
        "훅 실패\nexit 2\nstderr",
        "훅 완료",
        "훅 · Remember the tests",
        ">> 코드 리뷰 시작: current changes <<",
      ]);
    });

    test("Claude Code's record lines read in Korean with what they name as sent", () => {
      const rows = replay([
        events.notice("Ran 1 stop hook\nStop hook error: Reply in Korean.", {
          messageText: {
            kind: "claude.stopHooks",
            params: { count: 1, detail: "Stop hook error: Reply in Korean." },
          },
        }),
        events.notice("Read apps/a.ts (258 lines)", {
          messageText: {
            kind: "claude.record.readLines",
            params: { path: "apps/a.ts", count: 258 },
          },
        }),
        events.notice("Loaded CLAUDE.md", {
          messageText: { kind: "claude.record.loaded", params: { path: "CLAUDE.md" } },
        }),
        events.notice("Interacted with `/root`", {
          messageText: { kind: "codex.subagentActivity.interacted", params: { agent: "/root" } },
        }),
      ]);
      expect(texts(rows)).toEqual([
        "Stop 훅 1개 실행\nStop hook error: Reply in Korean.",
        "apps/a.ts 읽음 (258줄)",
        "CLAUDE.md 불러옴",
        "`/root`와(과) 주고받음",
      ]);
    });

    test("the goal a bare /goal shows reads in Korean with Codex's own values", () => {
      const params = {
        status: "active",
        objective: "Ship it",
        time: "1h 30m",
        tokens: "12.5K",
        commands: "/goal pause, /goal clear",
      };
      const rows = replay([
        events.notice("Goal", { messageText: { kind: "codex.command.goalShown", params } }),
      ]);
      expect(texts(rows)).toEqual([
        "목표\n상태: 진행 중\n목표: Ship it\n사용 시간: 1h 30m\n사용 토큰: 12.5K\n\n명령: /goal pause, /goal clear",
      ]);
    });
  });
});

describe("prompts in history", () => {
  test("a prompt is named by its message id, keeps who sent it and its images", () => {
    const sender = { kind: "agent", name: "Reviewer", taskId: "task", handback: true } as const;
    const rows = replay([
      events.user(
        "Reviewed",
        { messageId: "u1", sender, images: [{ mimeType: "image/png" }] },
        { provider: "claude", turnId: "t" },
      ),
    ]);
    expect(rows).toEqual([
      {
        kind: "user_message",
        id: "u1",
        messageId: "u1",
        text: "Reviewed",
        sender,
        nativeImages: [{ mimeType: "image/png" }],
        turnId: "t",
        timestamp: fixtureTime(0),
      },
    ]);
  });

  test("an image-only prompt stays, an empty one is left out", () => {
    const rows = replay([
      events.user("", { messageId: "image", images: [{ mimeType: "image/png" }] }),
      events.user(" \r\n", { messageId: "empty" }),
    ]);
    expect(rowIds(rows)).toEqual(["image"]);
  });

  test("the same text sent twice is two prompts, and a prompt delivered twice is one", () => {
    const rows = replay([
      events.user("Check", { messageId: "a" }),
      events.user("Check", { messageId: "b" }),
      events.user("Check", { messageId: "a" }),
    ]);
    expect(rowIds(rows)).toEqual(["a", "b"]);
    expect(reduceStreamUpdate(rows, events.user("Check", { messageId: "a" }), fixtureTime(5))).toBe(
      rows,
    );
  });

  test("a prompt without ids is named from its text, so a replay names it the same", () => {
    const history = [events.user("hello"), events.user("hello")];
    const rows = replay(history);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).not.toBe(rows[1]?.id);
    expect(rowIds(replay(history))).toEqual(rowIds(rows));
  });

  test("the Host's copy of a sent prompt joins it by the client's id and keeps how it was sent", () => {
    const image = {
      id: "shot",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "shot",
      createdAt: 0,
    } as const;
    const attachment = { type: "text", mimeType: "text/plain", title: "Notes", text: "x" } as const;
    const sent = createUserMessage({
      clientMessageId: "c1",
      text: "my words",
      images: [image],
      attachments: [attachment],
      timestamp: fixtureTime(),
    });
    for (const provider of ["codex", "claude", "copilot"]) {
      const rows = reduceStreamUpdate(
        [sent],
        events.user("Host words", { clientMessageId: "c1", messageId: "u1" }, { provider }),
        fixtureTime(1),
        { source: "canonical", timelineCursor: { epoch: "e", seq: 4 } },
      );
      expect(rows).toEqual([{ ...sent, messageId: "u1", timelineCursor: { epoch: "e", seq: 4 } }]);
    }
  });

  test("an echo of a prompt sets the turn it was answered in, or clears a guessed one", () => {
    const sent = createUserMessage({
      clientMessageId: "c1",
      text: "q",
      timestamp: fixtureTime(),
      turnId: "guess",
    });
    const echo = (turnId?: string) =>
      reduceStreamUpdate(
        [sent],
        events.user("q", { clientMessageId: "c1", messageId: "u" }, { turnId }),
        fixtureTime(1),
      )[0];
    expect(echo("real")?.turnId).toBe("real");
    expect(echo()).not.toHaveProperty("turnId");
    const empty = reduceStreamUpdate(
      [sent],
      events.user("", { clientMessageId: "c1" }, { turnId: "real" }),
      fixtureTime(1),
    );
    expect(empty).toMatchObject([{ id: "c1", turnId: "real", text: "q" }]);
  });

  test("a later copy by message id moves a prompt to the turn it came in", () => {
    const rows = replay([events.user("q", { messageId: "u" }, { turnId: "a" })], true);
    const moved = reduceStreamUpdate(
      rows,
      events.user("q", { messageId: "u" }, { turnId: "b" }),
      fixtureTime(3),
      {
        timelineCursor: { epoch: "e", seq: 9 },
      },
    );
    expect(moved).toMatchObject([{ turnId: "b", timelineCursor: { seq: 9 } }]);
  });

  test("prompts the client sent are matched by its id first, then by the Host's", () => {
    const local = createUserMessage({
      clientMessageId: "mine",
      text: "Check",
      timestamp: fixtureTime(),
    });
    const other = createUserMessage({
      clientMessageId: "theirs",
      messageId: "u1",
      text: "Check",
      timestamp: fixtureTime(),
    });
    const rows = reduceStreamUpdate(
      [other, local],
      events.user("Check", { clientMessageId: "mine", messageId: "u1" }),
      fixtureTime(1),
    );
    expect(rows).toMatchObject([{ id: "theirs" }, { id: "mine", messageId: "u1" }]);
  });
});
