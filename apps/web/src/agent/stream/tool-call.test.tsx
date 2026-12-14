// @vitest-environment jsdom
import { createCallDisclosure } from "@stoa/agent-core/call-disclosure";
import { foldRun } from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import type { ThoughtItem, ToolCallItem } from "@stoa/agent-core/transcript";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, signal } from "@stoa/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Wrench } from "@/ui/icons";
import { mountView, settle } from "../test-kit";
import { CallSheets } from "../tool-calls/call-sheet-host";
import { CallDisclosures } from "../tool-calls/expansion";
import { createCallSheet } from "../tool-calls/sheet";
import { DisclosureHolding } from "./disclosure";
import { type BadgeState, ExpandableBadge } from "./expandable-badge";
import { ReasoningRow, TaskChangeRow, ToolCallRow, type ToolCallRowProps } from "./tool-call";
import { ToolCallGroupRow, TurnWorkRow } from "./tool-call-group";
import { UnsupportedItemRow } from "./unsupported-item";

const compact = signal(false);
vi.mock("@stoa/agent-core/constants/layout", () => ({ isNarrowWindow: () => compact() }));

beforeEach(() => {
  compact.set(false);
  // jsdom lays nothing out; the rows measure through these.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

/** Mounts a row inside a conversation: its disclosure, its call sheet and its rows' hold. */
function inConversation<P>(view: (props: Accessor<P>) => Child, initial: P) {
  const calls = createCallDisclosure();
  const sheet = createCallSheet();
  const holds: string[] = [];
  const mounted = mountView((props: Accessor<P>) => {
    const Row = () => view(props);
    return (
      <CallDisclosures.Provider value={() => calls}>
        <CallSheets.Provider value={sheet}>
          <DisclosureHolding.Provider
            value={(apply) => {
              holds.push("held");
              apply();
            }}
          >
            <Row />
          </DisclosureHolding.Provider>
        </CallSheets.Provider>
      </CallDisclosures.Provider>
    );
  }, initial);
  const trigger = () =>
    mounted.container.querySelector<HTMLButtonElement>("[data-slot=collapsible-trigger]");
  return { ...mounted, calls, sheet, holds, trigger };
}

const shell = (output?: string): ToolCallDetail => ({
  type: "shell",
  command: "bun test",
  ...(output === undefined ? {} : { output }),
});

const call = (detail: ToolCallDetail, extra: Partial<ToolCallRowProps> = {}): ToolCallRowProps => ({
  itemId: "call-1",
  toolName: detail.type === "shell" ? "Bash" : "Edit",
  status: "completed",
  detail,
  ...extra,
});

describe("a tool call's row", () => {
  test("names its call and opens its details in place, held where it was pressed", async () => {
    const row = inConversation(ToolCallRow, call(shell("1 pass")));
    const { container, trigger } = row;
    expect(container.textContent).toBe("Shellbun test");
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");

    trigger()?.click();
    expect(row.holds).toEqual(["held"]);
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("1 pass");
    expect(row.calls.isOpen("call-1", false)).toBe(true);
    // The opened header frames the details below it.
    expect(trigger()?.className).toContain("rounded-b-none");
  });

  test("stays open while the call updates, and its details keep their elements", () => {
    const row = inConversation(ToolCallRow, call(shell("one\n"), { status: "running" }));
    row.trigger()?.click();
    const output = row.container.querySelector("[data-pmono]");
    row.props.set(call(shell("one\ntwo\n"), { status: "completed" }));
    expect(row.trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(row.container.querySelector("[data-pmono]")).toBe(output);
    expect(output?.textContent).toContain("two");
  });

  test("on a compact screen opens the conversation's sheet instead", () => {
    compact.set(true);
    const row = inConversation(ToolCallRow, call(shell("1 pass")));
    row.trigger()?.click();
    expect(row.trigger()?.getAttribute("aria-expanded")).toBe("false");
    expect(row.sheet.open()).toBe(true);
    expect(row.sheet.call()).toMatchObject({ name: "Shell", icon: "square_terminal" });
    expect(row.holds).toEqual([]);
  });

  test("only names a call that has nothing to open", () => {
    const row = inConversation(ToolCallRow, call({ type: "shell", command: "" }));
    expect(row.trigger()).toBeNull();
    expect(row.container.querySelector("[data-testid=tool-call-badge] > div > div")).not.toBeNull();
  });

  test("names a failure and uses full-strength target ink, with shine while running", () => {
    const row = inConversation(ToolCallRow, call(shell(), { status: "running" }));
    expect(row.container.querySelector(".lucide-square-terminal")).not.toBeNull();
    expect(row.container.querySelector("[data-shimmer-text]")?.textContent).toBe("Shell");
    expect(row.trigger()?.querySelector(".text-foreground")?.className).not.toContain("opacity-72");

    row.props.set(call(shell(), { status: "failed", error: "exit 1" }));
    expect(row.container.querySelector(".lucide-triangle-alert")).not.toBeNull();
    expect(row.trigger()?.getAttribute("aria-label")).toBe("Shell bun test 실패");
    expect(
      row.container.querySelector(".lucide-triangle-alert")?.parentElement?.className,
    ).toContain("text-destructive");
    expect(row.container.querySelector("[data-shimmer-text]")).toBeNull();
  });

  test("offers to open the file it edited without opening the row", async () => {
    const opened: string[] = [];
    const row = inConversation(
      ToolCallRow,
      call(
        { type: "edit", filePath: "/work/app/src/main.ts", oldString: "a", newString: "b" },
        { cwd: "/work/app", onOpenFilePath: (path) => opened.push(path) },
      ),
    );
    // Without a fine pointer nothing hovers the row, so the action is always there.
    const action = row.container.querySelector<HTMLButtonElement>(
      "[data-testid=tool-call-open-file]",
    );
    expect(action?.getAttribute("aria-label")).toBe("파일 열기");
    expect(action?.closest("[data-slot=collapsible-trigger]")).toBeNull();
    action?.click();
    await settle();
    expect(opened).toEqual(["/work/app/src/main.ts"]);
    expect(row.trigger()?.getAttribute("aria-expanded")).toBe("false");
  });
});

test.each([
  { failed: false, loading: false, glyph: ".lucide-wrench" },
  { failed: false, loading: true, glyph: ".lucide-wrench" },
  { failed: true, loading: false, glyph: ".lucide-triangle-alert" },
])("the leading glyph stays in place through disclosure and hover ($glyph / $loading)", (state) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(hover: hover) and (pointer: fine)",
    addEventListener() {},
  }));
  const row = inConversation(
    (props: Accessor<BadgeState>) => <ExpandableBadge state={props} testID="badge" />,
    { ...state, label: "Work", icon: Wrench, interactive: true, expanded: false } as BadgeState,
  );
  const root = row.container.querySelector("[data-testid=badge]");
  const leading = root?.querySelector(state.glyph);
  const end = root?.querySelector(".lucide-chevron-right")?.parentElement;
  expect(leading).toBeTruthy();
  expect(end?.className).toContain("size-4");
  expect(end?.className).toContain("opacity-0");
  for (const [hover, expanded] of [
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ] as const) {
    row.props.set({ ...row.props(), expanded });
    root?.dispatchEvent(new Event(hover ? "pointerenter" : "pointerleave"));
    expect(root?.querySelector(state.glyph)).toBe(leading);
    expect(root?.querySelector(".lucide-chevron-right")?.parentElement).toBe(end);
    expect(end?.classList.contains("opacity-0")).toBe(!hover && !expanded);
  }
});

describe("reasoning", () => {
  const thought = (status: ThoughtItem["status"]): ThoughtItem => ({
    kind: "thought",
    id: "thought-1",
    text: "Weighing both options",
    status,
    timestamp: new Date(0),
  });

  test("reads 추론 and opens to its text; shown open, it opens in place even when compact", () => {
    compact.set(true);
    const row = inConversation(ReasoningRow, { item: thought("ready"), open: true });
    expect(row.container.textContent).toContain("추론");
    expect(row.trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(row.container.textContent).toContain("Weighing both options");
  });
});

function toolItem(
  id: string,
  detail: ToolCallDetail,
  status: "running" | "completed" | "failed" = "completed",
) {
  return {
    kind: "tool_call",
    id,
    timestamp: new Date(0),
    payload: {
      source: "agent",
      data: { provider: "claude", callId: id, name: "Bash", detail, status, error: null },
    },
  } satisfies ToolCallItem;
}

describe("a run of tool calls", () => {
  const group = (running = false, failed = false) => {
    const calls = [
      toolItem("a", { type: "edit", filePath: "src/a.ts" }, failed ? "failed" : "completed"),
      toolItem("b", shell("ok"), running ? "running" : "completed"),
    ];
    return foldRun({ id: "a", calls, latest: calls[1] as ToolCallItem, isSealed: !running });
  };

  test("is named by what its calls did and opens to them behind the rail", () => {
    const changes: [string, boolean][] = [];
    const row = inConversation(ToolCallGroupRow, {
      group: group(),
      expanded: false,
      onExpandedChange: (id: string, open: boolean) => changes.push([id, open]),
    });
    expect(row.container.textContent).toBe("파일 1개 변경 그리고 셸 명령 1개 실행");
    row.trigger()?.click();
    expect(changes).toEqual([["a", true]]);
    expect(row.holds).toEqual(["held"]);

    row.props.set({ ...row.props(), expanded: true });
    const calls = row.container.querySelectorAll("[data-testid=tool-call-badge]");
    expect(calls).toHaveLength(2);
    expect(row.container.querySelector(".border-solid")?.contains(calls[0] as Node)).toBe(true);
  });

  test("shows its running call with a loader, then restores the tally and keeps the failure count", () => {
    const row = inConversation(ToolCallGroupRow, {
      group: group(true, true),
      expanded: false,
      onExpandedChange: () => {},
    });
    const failure = () => row.trigger()?.querySelector(".text-destructive")?.textContent;
    expect(row.trigger()?.getAttribute("aria-label")).toBe("Shell bun test · 실패 1");
    expect(failure()).toBe(" · 실패 1");
    expect(row.trigger()?.querySelector(".lucide-loader-circle")?.getAttribute("width")).toBe("12");
    row.props.set({ ...row.props(), group: group(false, true) });
    expect(row.trigger()?.getAttribute("aria-label")).toBe(
      "파일 1개 변경 그리고 셸 명령 1개 실행 · 실패 1",
    );
    expect(failure()).toBe(" · 실패 1");
    expect(row.trigger()?.querySelector(".lucide-wrench")).not.toBeNull();
    expect(row.trigger()?.querySelector(".lucide-triangle-alert")).toBeNull();
  });

  test("on a compact screen opens a sheet titled by the running call too", async () => {
    compact.set(true);
    const row = inConversation(ToolCallGroupRow, {
      group: group(true),
      expanded: true,
      onExpandedChange: () => {},
    });
    await settle();
    const sheet = document.querySelector("[data-testid=tool-call-group-sheet]");
    expect(sheet?.textContent).toContain("Shell bun test");
    expect(sheet?.querySelectorAll("[data-testid=tool-call-badge]")).toHaveLength(2);
    // The row itself stays closed and shines while a call runs.
    expect(row.trigger()?.getAttribute("aria-expanded")).toBe("false");
    expect(row.container.querySelector("[data-shimmer-text]")).not.toBeNull();
  });

  test.each([false, true])(
    "follows new calls only from near the old end (compact: %s)",
    async (phone) => {
      compact.set(phone);
      const expanded = group().run;
      const more = (n: number) => {
        const calls = Array.from({ length: n }, (_, i) => toolItem(String(i), shell()));
        return foldRun({ ...expanded, calls, latest: calls[n - 1] as ToolCallItem });
      };
      const row = inConversation(ToolCallGroupRow, {
        group: more(8),
        expanded: true,
        onExpandedChange: () => {},
      });
      await settle();
      const root = phone
        ? document.querySelector("[data-testid=tool-call-group-sheet]")
        : row.container;
      const box = root?.querySelector<HTMLElement>(".overflow-y-auto");
      if (!box) throw new Error("Expected a scrollable run");
      let top = 200;
      Object.defineProperties(box, {
        clientHeight: { get: () => 400 },
        scrollHeight: {
          get: () => box.querySelectorAll("[data-testid=tool-call-badge]").length * 100,
        },
        scrollTop: {
          get: () => top,
          set: (value: number) => {
            top = Math.min(value, box.scrollHeight - box.clientHeight);
          },
        },
      });
      row.props.set({ ...row.props(), group: more(9) });
      await settle();
      expect(box.scrollTop).toBe(200);
      box.scrollTop = 450;
      row.props.set({ ...row.props(), group: more(10) });
      await settle();
      expect(box.scrollTop).toBe(600);
    },
  );
});

describe("a turn's work", () => {
  test("names what the turn did and asks to open it", () => {
    const toggled: [string, boolean][] = [];
    const tools = {
      thoughtCount: 0,
      editedFileCount: 0,
      commandCount: 2,
      readFileCount: 3,
      searchCount: 0,
      otherToolCount: 0,
      failedCallCount: 2,
    };
    const row = inConversation(TurnWorkRow, {
      turn: {
        kind: "turn_summary",
        id: "summary",
        hostId: "host",
        expanded: false,
        tools,
        timestamp: new Date(0),
      },
      setExpanded: (id: string, open: boolean) => toggled.push([id, open]),
    });
    expect(row.container.textContent).toBe("셸 명령 2개 실행 그리고 파일 3개 읽음 · 실패 2");
    expect(row.trigger()?.getAttribute("aria-label")).toBe(
      "셸 명령 2개 실행 그리고 파일 3개 읽음 · 실패 2",
    );
    expect(row.trigger()?.querySelector(".lucide-triangle-alert")).toBeNull();
    row.trigger()?.click();
    expect(toggled).toEqual([["host", true]]);
  });
});

describe("a task list change", () => {
  test("names the change and opens to the list as it stood", () => {
    const row = inConversation(TaskChangeRow, {
      activity: { type: "started", task: "Run checks" },
      items: [
        { text: "Read code", completed: true },
        {
          text: "Run checks",
          activeForm: "Running checks",
          completed: false,
          status: "in_progress",
        },
      ],
    });
    expect(row.container.textContent).toBe("시작됨Run checks");
    row.trigger()?.click();
    expect(row.container.textContent).toContain("Read code");
    expect(row.container.textContent).toContain("Running checks");
    expect(row.container.querySelector(".lucide-circle-dot")).not.toBeNull();
  });

  test("a new list counts its tasks", () => {
    const row = inConversation(TaskChangeRow, {
      activity: { type: "created", count: 2 },
      items: [],
    });
    expect(row.container.textContent).toBe("작업 2개를 새로 추가함");
    row.trigger()?.click();
    expect(row.container.textContent).toContain("아직 작업이 없습니다.");
  });
});

test("an unsupported item names its kind", () => {
  const row = inConversation(UnsupportedItemRow, { kind: "map_card", raw: "{}" });
  expect(row.container.textContent).toBe("지원하지 않는 항목: map_card");
});
