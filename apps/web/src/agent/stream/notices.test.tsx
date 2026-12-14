// @vitest-environment jsdom

import { ANSWER_DRAW_LIMIT } from "@stoa/agent-core/answer-budget";
import type { PaneLinks } from "@stoa/agent-core/document-links";
import { signal, untrack } from "@stoa/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { AnswerPositionContext } from "./answer-position";
import { AssistantMessage, type AssistantMessageProps } from "./assistant-message";
import { CompactionMarker, compactionLabel, Notification, SpeakMessage } from "./notices";

beforeEach(() =>
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  ),
);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const links: PaneLinks = {
  scope: () => ({}),
};

const answer = (fields: Partial<AssistantMessageProps> = {}): AssistantMessageProps => ({
  text: "테스트를 **통과**했습니다.",
  phase: "complete",
  occurrenceKey: "agent:answer-1",
  links,
  commands: null,
  ...fields,
});

describe("an answer", () => {
  test("draws its Markdown, selectable, with the padding its neighbors leave it", async () => {
    const { container, props } = mountView(AssistantMessage, answer());
    await settle();
    const row = container.querySelector<HTMLElement>("[data-testid=assistant-message]");
    expect(row?.querySelector("strong")?.textContent).toBe("통과");
    expect(row?.className).toBe("flex select-text flex-col py-3");
    props.set(answer({ spacing: "compactBoth" }));
    expect(row?.className).toBe("flex select-text flex-col py-3 pt-0 pb-0");
  });

  test("offscreen output keeps growing, catches up on approach and never holds a search or completion", () => {
    vi.useFakeTimers();
    const position = signal<"visible" | "near" | "far">("far");
    const update = (text: string) => answer({ text, phase: "streaming" });
    const { container, props, unmount } = mountView(
      (value) => (
        <AnswerPositionContext.Provider value={position}>
          {() => untrack(() => AssistantMessage(value))}
        </AnswerPositionContext.Provider>
      ),
      update("a"),
    );
    const body = () => container.querySelector("article")?.textContent;
    props.set(update("ab"));
    vi.advanceTimersByTime(200);
    props.set(update("abc"));
    expect(body()).toBe("a");
    vi.advanceTimersByTime(50);
    expect(body()).toBe("abc");
    props.set(update("abcd"));
    position.set("near");
    expect(body()).toBe("abcd");
    props.set(update("abcde"));
    vi.advanceTimersByTime(99);
    expect(body()).toBe("abcd");
    vi.advanceTimersByTime(1);
    expect(body()).toBe("abcde");
    props.set(update("abcdef"));
    position.set("visible");
    expect(body()).toBe("abcdef");
    position.set("far");
    props.set(update("abcdefg"));
    props.set({ ...update("abcdefg"), whole: true });
    expect(body()).toBe("abcdefg");
    props.set(update("abcdefgh"));
    props.set(answer({ text: "**최종**" }));
    vi.advanceTimersByTime(300);
    expect(body()).toBe("최종");
    expect(container.querySelector("strong")?.textContent).toBe("최종");
    props.set(update("more"));
    props.set(update("more text"));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("past the length the conversation draws, ends with its full size once complete", async () => {
    const long = "가".repeat(ANSWER_DRAW_LIMIT + 10);
    const notice = (root: ParentNode) =>
      root.querySelector("[data-testid=assistant-message-capped-notice]")?.textContent;
    const { container, props } = mountView(
      AssistantMessage,
      answer({ text: long, phase: "streaming" }),
    );
    expect(notice(container)).toBeUndefined();
    props.set(answer({ text: long }));
    expect(notice(container)).toBe(`메시지는 ${long.length * 3}바이트까지만 표시됩니다.`);
    // Find shows all of it.
    props.set(answer({ text: long, whole: true }));
    expect(notice(container)).toBeUndefined();
  });
});

describe("the conversation's notices", () => {
  test("what the agent said aloud shows under 말함", () => {
    const { container } = mountView(SpeakMessage, { message: "빌드가 끝났습니다" });
    expect(container.textContent).toBe("말함빌드가 끝났습니다");
  });

  test("a notice is a card tinted for its level, its Markdown drawn as such", async () => {
    const { container, props } = mountView(Notification, {
      level: "warning" as "info" | "warning" | "error",
      message: "**주의**",
      markdown: false,
    });
    const card = () => container.firstElementChild as HTMLElement;
    expect(card().className).toContain("bg-warning-surface");
    expect(card().querySelector(".lucide-triangle-alert")?.getAttribute("class")).toContain(
      "text-warning",
    );
    expect(card().textContent).toBe("**주의**");
    props.set({ level: "error", message: "**실패**", markdown: true });
    await settle();
    expect(card().className).toContain("bg-danger-surface");
    expect(card().querySelector("strong")?.textContent).toBe("실패");
  });

  test("a compaction says it is busy, who asked for it, or how small the context became", () => {
    expect(compactionLabel({ status: "loading" })).toBe("압축하는 중...");
    expect(compactionLabel({ status: "completed", trigger: "auto" })).toBe(
      "자동 컨텍스트 압축 완료",
    );
    expect(compactionLabel({ status: "completed", trigger: "manual" })).toBe(
      "수동 컨텍스트 압축 완료",
    );
    expect(compactionLabel({ status: "completed", preTokens: 12_345 })).toBe(
      "컨텍스트를 12K 토큰으로 압축",
    );
    expect(compactionLabel({ status: "completed" })).toBe("컨텍스트가 압축되었습니다");
    const { container, props } = mountView(CompactionMarker, {
      status: "loading" as "loading" | "completed",
      trigger: undefined as "auto" | "manual" | undefined,
    });
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
    props.set({ status: "completed", trigger: "auto" });
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector(".lucide-scissors")).not.toBeNull();
    expect(container.textContent).toBe("자동 컨텍스트 압축 완료");
  });
});
