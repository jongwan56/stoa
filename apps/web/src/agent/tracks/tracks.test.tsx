// @vitest-environment jsdom

import type { SubagentRow } from "@stoa/agent-core/subagents/select";
import type { TodoEntry } from "@stoa/agent-core/transcript";
import type { AgentWarning } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, signal } from "@stoa/view";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { SubagentsTrack } from "./subagents";
import { AgentTaskList } from "./task-list";
import { TaskRow } from "./task-row";
import { ComposerTrackPill, ComposerTrackRow } from "./track-bar";
import { WarningsTrack } from "./warnings";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

/** The frames a panel takes to open, place itself and focus its first row. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const byTestID = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function press(element: Element | null) {
  element?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

async function open(pill: string) {
  press(byTestID(pill));
  await frames();
}

const show = (view: () => Child, active = true) => mountView(() => view(), {}, { active });

describe("a track pill", () => {
  const segments = () => [{ bucket: null, text: "하위 에이전트 3개" }];

  test("opens its panel, which a chosen row closes and a row that stays leaves open", async () => {
    const chosen: string[] = [];
    show(() => (
      <ComposerTrackPill testID="pill" segments={segments} panelTitle="하위 에이전트">
        <ComposerTrackRow testID="go" onPress={() => chosen.push("go")}>
          <span>Go</span>
        </ComposerTrackRow>
        <ComposerTrackRow testID="stay" closeOnSelect={false} onPress={() => chosen.push("stay")}>
          <span>Stay</span>
        </ComposerTrackRow>
      </ComposerTrackPill>
    ));
    expect(byTestID("pill")?.getAttribute("aria-label")).toBe("하위 에이전트 3개");
    await open("pill");
    expect(byTestID("pill")?.getAttribute("aria-expanded")).toBe("true");

    press(byTestID("stay"));
    await frames();
    expect(byTestID("pill")?.getAttribute("aria-expanded")).toBe("true");

    press(byTestID("go"));
    await frames();
    expect(chosen).toEqual(["stay", "go"]);
    expect(byTestID("pill")?.getAttribute("aria-expanded")).toBe("false");
  });

  test("closes for good when its Pane leaves the screen", async () => {
    const view = show(() => (
      <ComposerTrackPill testID="pill" segments={segments} panelTitle="하위 에이전트">
        <ComposerTrackRow testID="row" onPress={() => {}}>
          <span>Row</span>
        </ComposerTrackRow>
      </ComposerTrackPill>
    ));
    await open("pill");
    view.active.set(false);
    await frames();
    view.active.set(true);
    await frames();
    expect(byTestID("pill")?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the task list", () => {
  const tasks: TodoEntry[] = [
    { text: "Read code", completed: true, status: "completed" },
    { text: "Run checks", activeForm: "Running checks", completed: false, status: "in_progress" },
    { text: "Write notes", completed: false, status: "pending" },
  ];

  test("counts the finished tasks and lists each by its state", async () => {
    const list = signal<TodoEntry[] | undefined>(tasks);
    show(() => <AgentTaskList tasks={list} />);
    expect(byTestID("agent-task-list-header")?.textContent).toBe("작업 3개 중 1개 완료");
    await open("agent-task-list-header");
    const panel = byTestID("agent-task-list-header-panel");
    expect(panel?.textContent).toBe("Read codeRunning checksWrite notes");

    list.set(undefined);
    expect(byTestID("agent-task-list-header")).toBeNull();
  });

  const row = (task: TodoEntry) => mountView(TaskRow, { task }).container;

  test("a task in progress shows the running dot and its words while in progress", () => {
    const running = row(tasks[1] as TodoEntry);
    expect(running.textContent).toBe("Running checks");
    expect(running.querySelector("svg")?.classList.contains("lucide-circle-dot")).toBe(true);
    expect(running.querySelector("svg")?.getAttribute("stroke")).toBe("var(--primary)");
    expect(running.querySelector("span")?.classList.contains("text-foreground")).toBe(true);
  });

  test("a waiting task is a muted ring, a finished one a struck-through check", () => {
    const waiting = row(tasks[2] as TodoEntry);
    expect(waiting.querySelector("svg")?.classList.contains("lucide-circle")).toBe(true);
    expect(waiting.querySelector("span")?.className).toContain("text-muted-foreground");
    const done = row(tasks[0] as TodoEntry);
    expect(done.querySelector("svg")?.classList.contains("lucide-circle-check")).toBe(true);
    expect(done.querySelector("span")?.classList.contains("line-through")).toBe(true);
  });
});

describe("the warnings", () => {
  test("count in the pill and say where each came from over what it said", async () => {
    const warnings: AgentWarning[] = [
      { source: "startup", details: [{ message: "Config reloaded" }] } as AgentWarning,
      {
        source: "mcpServer",
        server: "docs",
        reports: [{ status: "failed", error: "Timed out", signInRequired: false }],
      } as AgentWarning,
    ];
    show(() => <WarningsTrack warnings={() => warnings} />);
    expect(byTestID("warnings-header")?.textContent).toBe("경고 2개");
    await open("warnings-header");
    const panel = byTestID("warnings-header-panel")?.textContent;
    expect(panel).toContain("시작Config reloaded");
    expect(panel).toContain("MCP · docsTimed out");
  });
});

describe("the subagents", () => {
  const subagent = (
    id: string,
    status: SubagentRow["status"],
    description: string,
  ): SubagentRow => ({
    id,
    parentAgentId: "lead",
    provider: "claude",
    title: "Explore",
    description,
    subtitle: null,
    status,
    createdAt: new Date(0),
  });

  test("count what runs, open a subagent's conversation and archive the finished", async () => {
    const opened: string[] = [];
    let archived = 0;
    const rows: Accessor<SubagentRow[]> = () => [
      subagent("a", "running", "Map routes"),
      subagent("b", "completed", "Read docs"),
    ];
    show(() => (
      <SubagentsTrack
        serverId="host"
        rows={rows}
        onOpenProviderSubagent={(parent, id) => opened.push(`${parent}/${id}`)}
        onArchiveFinished={() => archived++}
      />
    ));
    expect(byTestID("subagents-track-header")?.getAttribute("aria-label")).toBe("1개 실행 중");
    await open("subagents-track-header");
    expect(byTestID("subagents-track-row-a")?.getAttribute("aria-label")).toBe("Map routes");
    expect(byTestID("subagents-track-row-a")?.querySelector('[role="progressbar"]')).not.toBeNull();

    press(byTestID("subagents-track-archive-finished"));
    await frames();
    expect(archived).toBe(1);
    expect(byTestID("subagents-track-header")?.getAttribute("aria-expanded")).toBe("true");

    press(byTestID("subagents-track-row-b"));
    await frames();
    expect(opened).toEqual(["lead/b"]);
    expect(byTestID("subagents-track-stop-a")).toBeNull();
  });

  test("stop a running one at its row's end, where the agent does that", async () => {
    const opened: string[] = [];
    const stopped: string[] = [];
    show(() => (
      <SubagentsTrack
        serverId="host"
        rows={() => [
          subagent("a", "running", "Map routes"),
          subagent("b", "completed", "Read docs"),
        ]}
        onOpenProviderSubagent={(parent, id) => opened.push(`${parent}/${id}`)}
        onStop={() => async (id) => void stopped.push(id)}
      />
    ));
    await open("subagents-track-header");
    expect(byTestID("subagents-track-stop-b")).toBeNull();
    const stop = byTestID("subagents-track-stop-a");
    expect(stop?.getAttribute("aria-label")).toBe("중지: Map routes");
    press(stop);
    press(byTestID("subagents-track-stop-a"));
    await frames();
    expect(stopped).toEqual(["a"]);
    expect(opened).toEqual([]);
    expect(byTestID("subagents-track-header")?.getAttribute("aria-expanded")).toBe("true");
  });
});
