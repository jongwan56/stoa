import { describe, expect, it } from "vitest";

import {
  agentInProgressPanes,
  aggregateAgentStatus,
  attentionKind,
  attentionQueue,
  awaitsHandling,
  backgroundStatusText,
  completedAgentsRead,
  completionStatusText,
  groupAgentStatuses,
  nextAttentionPane,
  outcomeStatusText,
  quietOutcome,
  tabAgentStatuses,
  unreadBackgroundWait,
  visibleAgentStatus,
  visibleAgentStatuses,
  waitsOnBackground,
  workspaceAgentActivity,
} from "./agent-status";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";

const SHELL = { id: "b1", kind: "local_bash", description: "Run the tests" };
const AGENT = { id: "a1", kind: "local_agent", description: "Explore the auth flow" };

describe("agent status aggregation", () => {
  it("prioritizes failures, then active work, then completion", () => {
    const statuses = {
      completed: { paneId: "completed", state: "completed" as const },
      running: { paneId: "running", state: "running" as const },
      failed: { paneId: "failed", state: "failed" as const },
    };

    expect(aggregateAgentStatus(["completed"], statuses)).toBe("completed");
    expect(aggregateAgentStatus(["completed", "running"], statuses)).toBe("running");
    expect(aggregateAgentStatus(["completed", "running", "failed"], statuses)).toBe("failed");
  });

  it("keeps quiet idle and unavailable states out of navigation", () => {
    expect(visibleAgentStatus("idle")).toBeNull();
    expect(visibleAgentStatus("unavailable")).toBeNull();
    expect(aggregateAgentStatus([], {})).toBeNull();
  });

  it("keeps every visible Agent status grouped by Tab for navigation", () => {
    const first = {
      id: "t1",
      workspaceId: "w1",
      name: "Research",
      revision: 0,
      layout: { type: "leaf" as const, paneId: "running" },
      panes: {
        running: { id: "running", content: { type: "rootAgent" as const, provider: "codex" } },
        completed: {
          id: "completed",
          content: { type: "rootAgent" as const, provider: "codex" },
        },
        idle: { id: "idle", content: { type: "rootAgent" as const, provider: "codex" } },
      },
    };
    const second = {
      ...first,
      id: "t2",
      name: "Build",
      panes: {
        failed: { id: "failed", content: { type: "rootAgent" as const, provider: "codex" } },
      },
    };
    const statuses = {
      running: { paneId: "running", state: "running" as const },
      completed: { paneId: "completed", state: "completed" as const },
      idle: { paneId: "idle", state: "idle" as const },
      failed: { paneId: "failed", state: "failed" as const },
    };

    expect(tabAgentStatuses(first, statuses)).toEqual([statuses.running, statuses.completed]);
    expect(
      workspaceAgentActivity(
        { id: "w1", daemonId: "d1", name: "Workspace", revision: 0, tabIds: ["t1", "t2"] },
        { t1: first, t2: second },
        statuses,
      ).map(({ tab, statuses: activity }) => [tab.id, activity]),
    ).toEqual([
      ["t1", [statuses.running, statuses.completed]],
      ["t2", [statuses.failed]],
    ]);
  });
});

it("only mutes an aggregate when every completion is read", () => {
  const statuses = {
    one: { paneId: "one", state: "completed" as const, read: true },
    two: { paneId: "two", state: "completed" as const, read: false },
  };
  expect(completedAgentsRead(["one"], statuses)).toBe(true);
  expect(completedAgentsRead(["one", "two"], statuses)).toBe(false);
  expect(completedAgentsRead([], statuses)).toBe(false);
  expect(
    tabAgentStatuses(
      {
        id: "tab",
        workspaceId: "ws",
        name: "tab",
        revision: 0,
        layout: { type: "leaf", paneId: "one" },
        panes: { one: { id: "one", content: { type: "rootAgent", provider: "codex" } } },
      },
      statuses,
    )[0]?.read,
  ).toBe(true);
});

it("groups panes that draw the same status icon, including pending questions", () => {
  const groups = groupAgentStatuses([
    { paneId: "a", state: "completed", read: true },
    { paneId: "b", state: "running" },
    { paneId: "c", state: "completed", read: true },
    { paneId: "d", state: "completed", read: false },
    { paneId: "e", state: "running", pendingQuestion: true },
    { paneId: "f", state: "running", pendingQuestion: true },
  ]);
  expect(groups.map((group) => [group.key, group.statuses.map((status) => status.paneId)])).toEqual(
    [
      ["completed:true", ["a", "c"]],
      ["running:false", ["b"]],
      ["completed:false", ["d"]],
      ["question", ["e", "f"]],
    ],
  );
});

it("waits on background work whenever nothing waits on the user", () => {
  const backgroundTasks = [SHELL];
  // A completion or an idle Agent with work its provider will wake it for, read or not.
  expect(waitsOnBackground({ state: "completed", read: true, backgroundTasks })).toBe(true);
  expect(waitsOnBackground({ state: "idle", backgroundTasks })).toBe(true);
  expect(waitsOnBackground({ state: "completed", read: false, backgroundTasks })).toBe(true);
  expect(unreadBackgroundWait({ state: "completed", read: false, backgroundTasks })).toBe(true);
  expect(unreadBackgroundWait({ state: "completed", read: true, backgroundTasks })).toBe(false);
  expect(unreadBackgroundWait({ state: "idle", backgroundTasks })).toBe(false);
  expect(unreadBackgroundWait({ state: "completed", read: false })).toBe(false);
  // Running, failed and stopped turns show themselves.
  expect(waitsOnBackground({ state: "running", backgroundTasks })).toBe(false);
  expect(waitsOnBackground({ state: "failed", backgroundTasks })).toBe(false);
  expect(waitsOnBackground({ state: "completed", read: true, backgroundTasks: [] })).toBe(false);
  expect(
    visibleAgentStatuses(["idle", "quiet"], {
      idle: { paneId: "idle", state: "idle", backgroundTasks },
      quiet: { paneId: "quiet", state: "idle" },
    }).map((status) => status.paneId),
  ).toEqual(["idle"]);
});

it("names the first background work and counts the rest", () => {
  expect(backgroundStatusText([SHELL])).toBe("백그라운드 작업 중 · Run the tests");
  expect(backgroundStatusText([SHELL, AGENT])).toBe("백그라운드 작업 중 · Run the tests 외 1개");
  expect(backgroundStatusText([{ ...SHELL, description: " " }])).toBe("백그라운드 작업 중");
  expect(backgroundStatusText([SHELL], { unread: true })).toBe(
    "백그라운드 작업 중 · 읽지 않음 · Run the tests",
  );
});

it("groups panes waiting on background work apart from completions, splitting subagents and unread answers", () => {
  const groups = groupAgentStatuses([
    { paneId: "a", state: "completed", read: true, backgroundTasks: [SHELL] },
    { paneId: "b", state: "completed", read: true },
    { paneId: "c", state: "idle", backgroundTasks: [AGENT] },
    { paneId: "d", state: "completed", read: false, backgroundTasks: [SHELL] },
    { paneId: "e", state: "idle", backgroundTasks: [SHELL] },
    { paneId: "f", state: "completed", read: false, backgroundTasks: [AGENT] },
  ]);
  expect(groups.map((group) => [group.key, group.statuses.map((status) => status.paneId)])).toEqual(
    [
      ["background", ["a", "e"]],
      ["completed:true", ["b"]],
      ["subagent", ["c"]],
      ["background:unread", ["d"]],
      ["subagent:unread", ["f"]],
    ],
  );
  expect(groups[0]?.backgroundTasks).toEqual([SHELL, SHELL]);
});

it("names whether a completion or outcome is unseen, waits on the user or is done", () => {
  expect(completionStatusText({})).toBe("완료 · 읽지 않음");
  expect(completionStatusText({ read: true })).toBe("완료 · 처리 대기");
  expect(completionStatusText({ read: true, handled: true })).toBe("완료 · 처리됨");
  expect(outcomeStatusText("failed", {})).toBe("실패 · 읽지 않음");
  expect(outcomeStatusText("failed", { read: true })).toBe("실패 · 처리 대기");
  expect(outcomeStatusText("interrupted", { read: true, handled: true })).toBe("중단됨 · 처리됨");
});

describe("the next Pane that wants the user", () => {
  const status = (
    paneId: string,
    fields: NonNullable<Parameters<typeof attentionKind>[0]>,
  ): AgentPaneStatus => ({ paneId, ...fields });
  const statuses = {
    question: status("question", { state: "running", pendingQuestion: true }),
    failed: status("failed", { state: "failed" }),
    seenFailure: status("seenFailure", { state: "failed", read: true }),
    handledFailure: status("handledFailure", { state: "failed", read: true, handled: true }),
    stopped: status("stopped", { state: "interrupted" }),
    seenStop: status("seenStop", { state: "interrupted", read: true }),
    idle: status("idle", { state: "idle" }),
    unseen: status("unseen", { state: "completed" }),
    waiting: status("waiting", { state: "completed", read: true }),
    waiting2: status("waiting2", { state: "completed", read: true }),
    handled: status("handled", { state: "completed", read: true, handled: true }),
    background: status("background", {
      state: "completed",
      read: true,
      backgroundTasks: [SHELL],
    }),
    unseenBackground: status("unseenBackground", {
      state: "completed",
      backgroundTasks: [SHELL],
    }),
    running: status("running", { state: "running" }),
  };

  it("classifies immediate attention from pending questions and unread results only", () => {
    expect(attentionKind(statuses.question)).toBe("question");
    for (const outcome of ["failed", "unseen", "stopped"] as const) {
      expect(attentionKind(statuses[outcome])).toBe("outcome");
    }
    expect(attentionKind(statuses.unseenBackground)).toBe("background");
    // Read-but-unhandled outcomes stay in progress but do not demand immediate attention.
    for (const quiet of [
      "waiting",
      "seenFailure",
      "seenStop",
      "handled",
      "handledFailure",
      "background",
      "running",
      "idle",
    ] as const)
      expect(attentionKind(statuses[quiet])).toBeNull();
    expect(attentionKind(undefined)).toBeNull();
  });

  it("matches the attention queue to unread work and the progress view to unread, read-unhandled, running, and background", () => {
    const states: AgentPaneStatus["state"][] = [
      "idle",
      "unavailable",
      "running",
      "recovering",
      "completed",
      "interrupted",
      "failed",
    ];
    const flags = [false, true];
    for (let mask = 0; mask < 16; mask += 1) {
      const order = ["no-status", ...states];
      const generated: Record<string, AgentPaneStatus> = Object.fromEntries(
        states.map((state, index) => {
          const combination = (mask + index) % 16;
          return [
            state,
            {
              paneId: state,
              state,
              read: flags[combination & 1],
              handled: flags[(combination >> 1) & 1],
              pendingQuestion: flags[(combination >> 2) & 1],
              backgroundTasks: combination & 8 ? [SHELL] : [],
            },
          ];
        }),
      );
      // Unread queue membership: pending questions and any unread outcome (including unread background waits).
      const expectedUnread = new Set(
        order.filter((id) => {
          const status = generated[id];
          if (!status) return false;
          if (status.state === "running" && status.pendingQuestion) return true;
          return (
            (status.state === "completed" ||
              status.state === "failed" ||
              status.state === "interrupted") &&
            !status.read
          );
        }),
      );
      const visited = nextOrder(order, generated, null, expectedUnread.size);
      const found = new Set(visited);

      expect(found).toEqual(expectedUnread);
      expect(new Set(attentionQueue(order, generated))).toEqual(expectedUnread);
      expect(nextAttentionPane(order, generated, visited.at(-1) ?? null)).toBe(visited[0] ?? null);
      const workingOrWaiting = order.filter(
        (id) =>
          generated[id]?.state === "running" ||
          waitsOnBackground(generated[id]) ||
          awaitsHandling(generated[id]),
      );
      expect(new Set(agentInProgressPanes(order, generated))).toEqual(
        new Set([...found, ...workingOrWaiting]),
      );
    }
  });

  it("progress mixes runs and read answers by activity after questions and newest unread", () => {
    const statuses = {
      old: { paneId: "old", state: "completed", read: true, completedAt: 10 },
      run: { paneId: "run", state: "running", runningSince: 20 },
      recent: { paneId: "recent", state: "completed", read: true, completedAt: 30 },
      a: { paneId: "a", state: "completed", completedAt: 1 },
      b: { paneId: "b", state: "completed", completedAt: 2 },
      q: { paneId: "q", state: "running", pendingQuestion: true, pendingQuestionSince: 5 },
      first: { paneId: "first", state: "running", pendingQuestion: true, pendingQuestionSince: 3 },
    } satisfies Record<string, AgentPaneStatus>;
    expect(agentInProgressPanes(Object.keys(statuses), statuses)).toEqual([
      "first",
      "q",
      "b",
      "a",
      "recent",
      "run",
      "old",
    ]);
  });

  function nextOrder(
    order: string[],
    map: Record<string, AgentPaneStatus>,
    current: string | null,
    count = order.length,
  ) {
    return Array.from({ length: count }, () => {
      current = nextAttentionPane(order, map, current);
      return current;
    });
  }

  const outcomes = ["completed", "failed", "interrupted"] as const;
  const times = [undefined, 100, 200, 200, 300];
  const entries = [...outcomes, ...outcomes.slice(0, 2)].map((state, index) => ({
    paneId: `pane-${index}`,
    state,
  }));
  const order = entries.map(({ paneId }) => paneId);

  it("removes an outcome from the attention queue once it is read", () => {
    const a: AgentPaneStatus = { paneId: "a", state: "completed", completedAt: 100, read: false };
    const map: Record<string, AgentPaneStatus> = {
      a,
      b: { paneId: "b", state: "failed", completedAt: 200, read: false },
      c: { paneId: "c", state: "interrupted", completedAt: 300, read: true },
    };
    expect(nextOrder(["a", "b", "c"], map, null, 2)).toEqual(["a", "b"]);
    const afterReadA: Record<string, AgentPaneStatus> = { ...map, a: { ...a, read: true } };
    expect(nextOrder(["a", "b", "c"], afterReadA, null, 2)).toEqual(["b", "b"]);
  });

  it("orders unread outcomes by completion time, with missing times first and ties in layout order", () => {
    for (let offset = 0; offset < times.length; offset += 1) {
      const map = Object.fromEntries(
        entries.map((entry, index): [string, AgentPaneStatus] => [
          entry.paneId,
          {
            ...entry,
            read: false,
            completedAt: times[(offset + index) % times.length],
            // IDs indicate turn start. Invert their order relative to the rotation.
            completionTurnId: String(times.length - ((offset + index) % times.length)),
          },
        ]),
      );
      for (const current of [null, ...order]) {
        const oldestFirst = times
          .filter((time, index) => times.indexOf(time) === index)
          .flatMap((time) => order.filter((paneId) => map[paneId]?.completedAt === time));
        const start = current === null ? 0 : oldestFirst.indexOf(current) + 1;
        expect(nextOrder(order, map, current)).toEqual([
          ...oldestFirst.slice(start),
          ...oldestFirst.slice(0, start),
        ]);
      }
    }
  });

  it("takes the oldest pending question first, ahead of unread outcomes and unread background waits", () => {
    const map: Record<string, AgentPaneStatus> = {
      ...statuses,
      latest: { ...statuses.question, paneId: "latest", pendingQuestionSince: 200 },
      oldest: { ...statuses.question, paneId: "oldest", pendingQuestionSince: 100 },
      unseen: { ...statuses.unseen, completedAt: 50 },
    };
    const order = ["unseenBackground", "latest", "unseen", "waiting", "oldest"];
    expect(nextOrder(order, map, null, 4)).toEqual([
      "oldest",
      "latest",
      "unseen",
      "unseenBackground",
    ]);
  });

  it("visits every attention Pane once per cycle without changing statuses", () => {
    const map: Record<string, AgentPaneStatus> = {
      ...statuses,
      a: { ...statuses.unseen, paneId: "a", completedAt: 100 },
      b: { ...statuses.unseen, paneId: "b", completedAt: 200 },
      c: { ...statuses.unseen, paneId: "c", completedAt: 300 },
    };
    const order = ["c", "unseenBackground", "idle", "waiting", "b", "question", "a"];
    const cycle = ["question", "a", "b", "c", "unseenBackground"];
    const visited = nextOrder(order, map, "idle", cycle.length * 2);
    expect(visited).toEqual([...cycle, ...cycle]);
  });

  it("starts at the first Pane and wraps in layout order within ties", () => {
    expect(nextAttentionPane(["waiting", "unseen", "question"], statuses, null)).toBe("question");
    expect(nextAttentionPane(["unseenBackground", "unseen"], statuses, null)).toBe("unseen");
    expect(nextAttentionPane(["unseenBackground", "background"], statuses, null)).toBe(
      "unseenBackground",
    );
    const map: Record<string, AgentPaneStatus> = {
      ...statuses,
      unseen2: { ...statuses.unseen, paneId: "unseen2" },
    };
    const order = ["unseen", "waiting", "handled", "unseen2", "running"];
    expect(nextAttentionPane(order, map, null)).toBe("unseen");
    expect(nextAttentionPane(order, map, "unseen")).toBe("unseen2");
    expect(nextAttentionPane(order, map, "unseen2")).toBe("unseen");
    expect(nextAttentionPane(["unseen", "waiting", "handled"], map, "unseen")).toBe("unseen");
    expect(nextAttentionPane(["waiting", "handled", "running"], map, null)).toBeNull();
  });
});

it("leaves handled completions out of the marks, unless background work will wake them", () => {
  const statuses = {
    waiting: { paneId: "waiting", state: "completed" as const, read: true },
    handled: { paneId: "handled", state: "completed" as const, read: true, handled: true },
    woken: {
      paneId: "woken",
      state: "completed" as const,
      read: true,
      handled: true,
      backgroundTasks: [SHELL],
    },
  };
  expect(quietOutcome(statuses.waiting)).toBe(false);
  expect(quietOutcome(statuses.handled)).toBe(true);
  expect(quietOutcome(statuses.woken)).toBe(false);
  expect(quietOutcome({ state: "failed", read: true, handled: true })).toBe(true);
  expect(
    visibleAgentStatuses(["waiting", "handled", "woken"], statuses).map((status) => status.paneId),
  ).toEqual(["waiting", "woken"]);
});
