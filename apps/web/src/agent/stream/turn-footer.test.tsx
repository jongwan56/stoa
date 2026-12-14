// @vitest-environment jsdom
import { agentFromReport } from "@stoa/agent-core/pane-snapshot";
import type { StreamItem } from "@stoa/agent-core/transcript";
import type { AgentTurnRetry } from "@stoa/agent-protocol/agent-types";
import { AgentReportSchema } from "@stoa/agent-protocol/pane-wire";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { agentReport, mountView, settle } from "../test-kit";
import {
  CompletedTurnFooterRow,
  type FinishedTurnProps,
  TurnFooter,
  type TurnFooterProps,
} from "./turn-footer";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("@stoa/agent-core/conversation-clipboard", () => ({
  copyMarkdown: async (markdown: string) => {
    copied.push(markdown);
  },
}));

const NOW = Date.parse("2026-11-16T06:00:00.000Z");
let mouse = true;

/** Runs the clock by hand from `NOW`. */
const handClock = () =>
  vi.useFakeTimers({
    now: NOW,
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });

beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query.includes("pointer: fine") ? mouse : false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  mouse = true;
  copied.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const at = (iso: string) => new Date(iso);
const place = { epoch: "page-1", seq: 9 };
const turn: StreamItem[] = [
  { kind: "user_message", id: "ask", text: "고쳐 주세요", timestamp: at("2026-11-16T05:59:00Z") },
  {
    kind: "assistant_message",
    id: "plan",
    text: "먼저 테스트를 봅니다.",
    timestamp: at("2026-11-16T05:59:10Z"),
  },
  {
    kind: "assistant_message",
    id: "done",
    text: "고쳤습니다.",
    timestamp: at("2026-11-16T05:59:30Z"),
    messageId: "reply-9",
    timelineCursor: place,
  },
];

const finished = (fields: Partial<FinishedTurnProps> = {}): FinishedTurnProps => ({
  items: turn,
  startIndex: 2,
  timing: { endedAt: at("2026-11-16T05:59:30Z"), workedMs: 14_000 },
  supportsTimelineCursor: true,
  ...fields,
});

const shown = (root: ParentNode) =>
  root.querySelector("[data-testid=turn-footer-timing-label]")?.textContent;
const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) => element.getAttribute("aria-label") === name,
  );
const point = (element: Element | null | undefined, type: string, pointerType = "mouse") =>
  element?.dispatchEvent(new PointerEvent(type, { pointerType }));

async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

describe("a finished turn's footer", () => {
  test.each([
    ["failed", "실패", "failed"],
    ["interrupted", "중단됨", "interrupted"],
  ] as const)(
    "shows a recorded %s outcome before timing, even when untimed",
    (outcome, label, icon) => {
      const { container, props } = mountView(CompletedTurnFooterRow, finished({ outcome }));
      const status = container.querySelector(".agent-runtime-status");
      const timing = container.querySelector("[data-testid=turn-footer-timing-label]");
      expect(status?.textContent).toBe(label);
      expect(status?.querySelector(`svg.agent-status-${icon}`)?.getAttribute("aria-hidden")).toBe(
        "true",
      );
      expect(status && timing && status.compareDocumentPosition(timing)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      props.set(finished({ outcome, timing: undefined }));
      expect(container.querySelector(".agent-runtime-status")?.textContent).toBe(label);
      expect(shown(container)).toBeUndefined();
      props.set(finished());
      expect(container.querySelector(".agent-runtime-status")).toBeNull();
      expect(shown(container)).toBe("14s 소요");
    },
  );

  test("names how long the turn worked, and when it ended while that is pointed at", () => {
    const { container } = mountView(CompletedTurnFooterRow, finished());
    expect(shown(container)).toBe("14s 소요");
    const label = button(
      container,
      `14s 소요, ${container.querySelector(".-ml-\\[100\\%\\]")?.textContent}에 끝남`,
    );
    expect(label).toBeTruthy();
    point(label, "pointerenter");
    expect(shown(container)).not.toBe("14s 소요");
    expect(shown(container)).toBe(container.querySelector(".-ml-\\[100\\%\\]")?.textContent);
    // A finger does not point.
    point(label, "pointerleave", "touch");
    expect(shown(container)).not.toBe("14s 소요");
    point(label, "pointerleave");
    expect(shown(container)).toBe("14s 소요");
  });

  test("shows both on a screen without a fine pointer, and when it ended without a known start", () => {
    mouse = false;
    const { container, props } = mountView(CompletedTurnFooterRow, finished());
    expect(shown(container)).toMatch(/^14s 소요, .+에 끝남$/);
    props.set(finished({ timing: { endedAt: at("2026-11-16T05:59:30Z"), workedMs: null } }));
    expect(shown(container)).not.toMatch(/소요/);
    expect(container.querySelector("button[aria-label$='에 끝남']")).toBeNull();
    props.set(finished({ timing: undefined }));
    expect(shown(container)).toBeUndefined();
    expect(button(container, "턴 복사")).toBeTruthy();
  });

  test("copies the turn's answer, every part of it", async () => {
    handClock();
    const { container } = mountView(CompletedTurnFooterRow, finished());
    button(container, "턴 복사")?.click();
    await Promise.resolve();
    expect(copied).toEqual(["먼저 테스트를 봅니다.\n\n고쳤습니다."]);
    expect(button(container, "복사됨")).toBeTruthy();
    vi.advanceTimersByTime(1500);
    expect(button(container, "턴 복사")).toBeTruthy();
  });

  test("forks the agent's session up to the answer, by its place and id", async () => {
    const fork = vi.fn(async () => undefined);
    const { container, props } = mountView(
      CompletedTurnFooterRow,
      finished({ onForkAssistantTurn: fork }),
    );
    button(container, "이 대화에서 분기")?.click();
    await frames();
    document.querySelector<HTMLElement>("[data-testid=assistant-fork-menu-new-tab]")?.click();
    await frames();
    expect(fork).toHaveBeenCalledExactlyOnceWith({
      target: "tab",
      boundary: { boundaryCursor: place, boundaryMessageId: "reply-9" },
    });
    // An answer the Host cannot find offers no fork, and a turn not ending in one copies nothing.
    props.set(finished({ onForkAssistantTurn: fork, startIndex: 1 }));
    expect(button(container, "이 대화에서 분기")).toBeUndefined();
    props.set(finished({ onForkAssistantTurn: fork, startIndex: 0 }));
    expect(button(container, "턴 복사")).toBeUndefined();
  });

  test("forks the last finished turn without a boundary when the agent only forks from the end", async () => {
    const forkTail = vi.fn();
    const tailOnlyAnswer: StreamItem = {
      kind: "assistant_message",
      id: "tail",
      text: "Done.",
      timestamp: at("2026-11-16T05:59:30Z"),
    };
    const { container } = mountView(
      TurnFooter,
      running({
        running: false,
        host: { itemId: "tail", items: [tailOnlyAnswer], startIndex: 0 },
        onForkTail: forkTail,
      }),
    );
    button(container, "이 대화에서 분기")?.click();
    await frames();
    document.querySelector<HTMLElement>("[data-testid=assistant-fork-menu-new-tab]")?.click();
    await frames();
    expect(forkTail).toHaveBeenCalledExactlyOnceWith("tab");
  });
});

const RETRY: AgentTurnRetry = {
  attempt: 2,
  maxRetries: 10,
  retryAt: "2026-11-16T06:00:04.200Z",
  errorStatus: 529,
  error: "overloaded",
};

const running = (fields: Partial<TurnFooterProps> = {}): TurnFooterProps => ({
  running: true,
  since: new Date(Date.now() - 12_000),
  host: null,
  supportsTimelineCursor: false,
  ...fields,
});

describe("a running turn's footer", () => {
  test("shows the working mark and counts the time running each second", () => {
    handClock();
    const { container } = mountView(TurnFooter, running());
    expect(container.querySelector("[data-testid=turn-working-indicator]")).not.toBeNull();
    const elapsed = () =>
      container.querySelector("[data-testid=turn-working-elapsed]")?.textContent;
    expect(elapsed()).toBe("12s");
    vi.advanceTimersByTime(3_000);
    expect(elapsed()).toBe("15s");
    expect(button(container, "턴 복사")).toBeUndefined();
  });

  test("holds its clock still while the Pane is hidden", () => {
    handClock();
    const { container, active } = mountView(TurnFooter, running());
    const elapsed = () =>
      container.querySelector("[data-testid=turn-working-elapsed]")?.textContent;
    active.set(false);
    vi.advanceTimersByTime(5_000);
    expect(elapsed()).toBe("12s");
    active.set(true);
    expect(elapsed()).toBe("17s");
  });

  test("forks the session as it is now", async () => {
    const fork = vi.fn();
    const { container } = mountView(TurnFooter, running({ onForkInFlightTurn: fork }));
    button(container, "이 대화에서 분기")?.click();
    await frames();
    document.querySelector<HTMLElement>("[data-testid=assistant-fork-menu-new-workspace]")?.click();
    await frames();
    expect(fork).toHaveBeenCalledExactlyOnceWith("workspace");
  });

  test("gives way to the last finished turn's footer once the turn ends", () => {
    const { container, props } = mountView(TurnFooter, running());
    props.set(running({ running: false, host: { itemId: "done", ...finished() } }));
    expect(container.querySelector("[data-testid=turn-working-indicator]")).toBeNull();
    expect(shown(container)).toBe("14s 소요");
    props.set(running({ running: false }));
    expect(container.textContent).toBe("");
  });
});

// A failed request the running turn waits to retry shows by the working mark, as the agent's
// terminal shows it in place of its spinner (Stoa patch 0029).
describe("a request the turn waits to retry", () => {
  beforeEach(handClock);
  const status = (root: ParentNode) =>
    root.querySelector("[data-testid=turn-retry-status]")?.textContent;

  test("shows what failed, a countdown to the retry and the attempt", () => {
    const { container } = mountView(TurnFooter, running({ retry: RETRY }));
    expect(status(container)).toBe("API 오류 (529) · 5s 후 다시 시도 · 시도 2/10");
    vi.advanceTimersByTime(2_000);
    expect(status(container)).toBe("API 오류 (529) · 3s 후 다시 시도 · 시도 2/10");
    vi.advanceTimersByTime(3_000);
    expect(status(container)).toBe("API 오류 (529) · 다시 시도하는 중 · 시도 2/10");
  });

  test("names a reached limit, and a request that got no HTTP response a connection error", () => {
    const { container, props } = mountView(
      TurnFooter,
      running({ retry: { ...RETRY, error: "rate_limit", errorStatus: 429 } }),
    );
    expect(status(container)).toMatch(/^사용 한도 도달 · /);
    // As Claude Code 2.1.325 reports a refused connection.
    props.set(running({ retry: { ...RETRY, error: "unknown", errorStatus: null } }));
    expect(status(container)).toMatch(/^연결 오류 · /);
  });

  test("in the agent's own words shows as its terminal shows it, the failure after it", () => {
    // Codex's status for a stream it reconnects.
    const line = (root: ParentNode) => root.querySelector("[data-testid=turn-status]");
    const { container, props } = mountView(
      TurnFooter,
      running({
        status: { message: "Reconnecting... 2/5", detail: "Stream disconnected before completion" },
      }),
    );
    expect(line(container)?.textContent).toBe(
      "Reconnecting... 2/5 · Stream disconnected before completion",
    );
    props.set(
      running({ status: { message: "Reconnecting... waiting for network", detail: null } }),
    );
    expect(line(container)?.textContent).toBe("Reconnecting... waiting for network");
    // A retry the turn waits on says more than the status.
    props.set(running({ retry: RETRY, status: { message: "Reconnecting...", detail: null } }));
    expect(line(container)).toBeNull();
    props.set(running());
    expect(status(container)).toBeUndefined();
  });

  test("comes from the active turn of the Host's snapshot, and only while it runs", () => {
    const report = (fields: object) =>
      agentFromReport(AgentReportSchema.parse({ ...agentReport(), ...fields }), "host");
    const startedAt = "2026-11-16T05:59:48.000Z";
    expect(
      report({ status: "running", activeTurn: { turnId: "t", startedAt, retry: RETRY } }).turnRetry,
    ).toEqual(RETRY);
    const waiting = { message: "Reconnecting... 2/5", detail: null };
    expect(
      report({ status: "running", activeTurn: { turnId: "t", startedAt: null, status: waiting } })
        .turnStatus,
    ).toEqual(waiting);
    expect(report({ status: "idle", activeTurn: null }).turnRetry).toBeNull();
  });
});
