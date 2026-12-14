// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mountView } from "../test-kit";
import { createToasts, ToastViewport } from "./toast";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function show(active = true) {
  const toasts = createToasts();
  const view = mountView(() => <ToastViewport toasts={toasts} />, null, { active });
  return { ...toasts, ...view };
}

const cards = (role: "alert" | "status") =>
  [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)].map(
    (message) => message.parentElement?.parentElement as HTMLElement,
  );
const toast = (role: "alert" | "status" = "status") => cards(role)[0];
const messages = (role: "alert" | "status") =>
  cards(role).map((card) => card.querySelector('[data-testid="app-toast-message"]')?.textContent);
const mark = (role: "alert" | "status" = "status") =>
  toast(role)?.querySelector("svg")?.getAttribute("class");

test("info uses a polite status and fades after 3.2 seconds", () => {
  const { api } = show();
  api.show("안내", { tone: "info" });
  expect(messages("alert")).toEqual([]);
  expect(messages("status")).toEqual(["안내"]);
  expect(toast()?.dataset.testid).toBe("app-toast");
  expect(mark()).toContain("lucide-info");
  expect(mark()).toContain("text-primary");
  vi.advanceTimersByTime(3_199);
  expect(toast()?.dataset.state).toBe("open");
  vi.advanceTimersByTime(1);
  expect(toast()?.dataset.state).toBe("closed");
  expect(toast()?.className).toContain("animate-out");
  vi.advanceTimersByTime(150);
  expect(toast()).toBeUndefined();
});

test("errors survive copying and timers, and the close action dismisses only its own error", () => {
  const { api } = show();
  const dismissed = vi.fn();
  api.error("읽지 못했습니다");
  api.show("저장하지 못했습니다", { tone: "error", visibleMs: 100, onDismiss: dismissed });
  api.copied("경로");
  expect(messages("alert")).toEqual(["읽지 못했습니다", "저장하지 못했습니다"]);
  expect(mark("alert")).toContain("text-destructive");
  expect(messages("status")[0]).toContain("경로");
  expect(mark()).toContain("lucide-circle-check");
  expect(mark()).toContain("text-foreground");
  expect(
    [...document.querySelectorAll('[data-testid="app-toast-message"]')].map((message) =>
      message.parentElement?.getAttribute("role"),
    ),
  ).toEqual(["alert", "alert", "status"]);
  vi.advanceTimersByTime(10_000);
  expect(messages("alert")).toEqual(["읽지 못했습니다", "저장하지 못했습니다"]);
  expect(messages("status")).toEqual([]);
  expect(dismissed).not.toHaveBeenCalled();
  cards("alert")[1]?.querySelector<HTMLButtonElement>('button[aria-label="닫기"]')?.click();
  expect(messages("alert")).toEqual(["읽지 못했습니다"]);
  expect(dismissed).toHaveBeenCalledOnce();
});

test("shows the Error's message, preserves reported strings and gives unknown causes a generic message", () => {
  const { api } = show();
  api.error(new Error("이 화면을 열 수 없습니다"));
  api.error("파일을 찾을 수 없습니다.");
  api.error({ message: "internal detail" });
  expect(messages("alert")).toEqual([
    "이 화면을 열 수 없습니다",
    "파일을 찾을 수 없습니다.",
    "알 수 없는 오류가 발생했습니다.",
  ]);
});

test("a duplicate reports through the existing live region without replacing or moving the row", () => {
  const { api } = show();
  api.error(new Error("이 화면을 열 수 없습니다"));
  api.error("파일을 찾을 수 없습니다.");
  const card = toast("alert");
  const alert = card?.querySelector('[role="alert"]');
  const liveText = alert?.querySelector(".sr-only");
  expect(liveText?.textContent).toBe("이 화면을 열 수 없습니다");

  const duplicateDismissed = vi.fn();
  const dismissDuplicate = api.show("이 화면을 열 수 없습니다", {
    tone: "error",
    onDismiss: duplicateDismissed,
  });
  expect(messages("alert")).toEqual(["이 화면을 열 수 없습니다", "파일을 찾을 수 없습니다."]);
  expect(toast("alert")).toBe(card);
  expect(liveText?.textContent).toBe("");
  vi.advanceTimersByTime(32);
  expect(card?.querySelector('[role="alert"]')).toBe(alert);
  expect(liveText?.textContent).toBe("이 화면을 열 수 없습니다");
  dismissDuplicate();
  vi.advanceTimersByTime(10_000);
  expect(toast("alert")).toBe(card);
  expect(duplicateDismissed).not.toHaveBeenCalled();
});

test("keeps three visible cards, dropping the oldest error when a fourth arrives", () => {
  const { api } = show();
  const oldest = vi.fn();
  const dismissOldest = api.show("첫째", { tone: "error", onDismiss: oldest });
  for (const message of ["둘째", "셋째", "넷째"]) api.error(message);
  expect(oldest).toHaveBeenCalledOnce();
  dismissOldest();
  expect(oldest).toHaveBeenCalledOnce();
  api.show("상태", { tone: "success" });
  expect(messages("alert")).toEqual(["둘째", "셋째", "넷째"]);
  expect(toast()?.classList.contains("hidden")).toBe(true);
  vi.advanceTimersByTime(6_000);
  expect(toast()?.dataset.state).toBe("open");
  toast("alert")?.querySelector<HTMLButtonElement>('button[aria-label="닫기"]')?.click();
  expect(messages("alert")).toEqual(["셋째", "넷째"]);
  expect(toast()?.classList.contains("hidden")).toBe(false);
});

test("the timer counts only the time the Pane is shown and the pointer is away", () => {
  const { api, active } = show(false);
  api.show("복사했습니다", { tone: "success" });
  vi.advanceTimersByTime(5_000);
  expect(toast()?.dataset.state).toBe("open");
  active.set(true);
  vi.advanceTimersByTime(2_000);
  const card = toast()?.firstElementChild;
  card?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  vi.advanceTimersByTime(10_000);
  expect(toast()?.dataset.state).toBe("open");
  card?.dispatchEvent(new PointerEvent("pointerleave"));
  vi.advanceTimersByTime(1_000);
  active.set(false);
  vi.advanceTimersByTime(10_000);
  expect(toast()?.dataset.state).toBe("open");
  active.set(true);
  vi.advanceTimersByTime(199);
  expect(toast()?.dataset.state).toBe("open");
  vi.advanceTimersByTime(1);
  expect(toast()?.dataset.state).toBe("closed");
});

test("a notice replaces only the previous notice, respecting its dismissal handle", () => {
  const { api } = show();
  api.show("   ");
  expect(messages("status")).toEqual([]);
  const left = vi.fn();
  const dismissFirst = api.show("첫째", { onDismiss: left, visibleMs: null });
  api.show("둘째", { testID: "usage-warning-toast", tone: "warning" });
  expect(left).toHaveBeenCalledOnce();
  expect(messages("status")).toEqual(["둘째"]);
  expect(toast()?.dataset.testid).toBe("usage-warning-toast");
  dismissFirst();
  expect(messages("status")).toEqual(["둘째"]);
  const dismiss = api.show("셋째", { visibleMs: null });
  vi.advanceTimersByTime(60_000);
  expect(messages("status")).toEqual(["셋째"]);
  expect(mark()).toBeUndefined();
  dismiss();
  expect(toast()?.dataset.state).toBe("closed");
});
