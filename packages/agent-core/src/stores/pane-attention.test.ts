import {
  isPaneInteractionKey,
  type NoticeView,
  noticeReader,
  READ_DWELL_MS,
} from "@stoa/agent-core/pane-attention";
import { afterEach, expect, test, vi } from "vitest";

const unread: NoticeView = {
  windowActive: true,
  paneFocused: true,
  ready: true,
  atEnd: true,
  notice: true,
  unread: true,
  reason: "finished",
};

function reader(options: { canRead?: () => boolean; dwellMs?: number } = {}) {
  const clear = vi.fn(async () => {});
  const looked = vi.fn();
  const onError = vi.fn();
  return {
    clear,
    looked,
    onError,
    notices: noticeReader({
      clear,
      looked,
      onError,
      canRead: options.canRead,
      dwellMs: options.dwellMs,
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("entering an unread Pane reads it after the dwell once ready and at the end", async () => {
  vi.useFakeTimers();
  const { clear, looked, onError, notices } = reader();
  notices.update({ ...unread, ready: false });
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS - 1);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(onError).not.toHaveBeenCalled();
});

test("passing through a Pane faster than the dwell does not mark it read", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, paneFocused: false });
  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS / 2);
  notices.update({ ...unread, paneFocused: false });
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();
});

test("returning focus to the window alone never auto-reads an already-open Pane", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  // Pane was already open while the window was in the background and a finish arrived.
  notices.update({ ...unread, windowActive: false, notice: false, unread: false });
  notices.update({ ...unread, windowActive: false });
  // Window regains focus (e.g. Cmd+Tab, closing a covering window, or clicking another tab).
  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS * 3);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  // Direct interaction inside the Pane then marks it read immediately.
  notices.interact();
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("a notice raised while the Pane is already open waits for direct interaction", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, notice: false, unread: false });
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  notices.interact();
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("scrolled-up Panes do not mark unread until reaching the end", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, atEnd: false });
  notices.interact();
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  notices.update({ ...unread, atEnd: true });
  vi.advanceTimersByTime(READ_DWELL_MS);
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("canRead gates both Server receipts and Host attention clears together", () => {
  vi.useFakeTimers();
  let allowed = false;
  const { clear, looked, notices } = reader({ canRead: () => allowed });
  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  // Becoming readable later must not retroactively fire an unattended entry dwell.
  allowed = true;
  notices.update({ ...unread });
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  // Explicit interaction inside the Pane now succeeds.
  notices.interact();
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("a permission notice recalls personal receipts without clearing Host attention", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, reason: "permission" });
  vi.advanceTimersByTime(READ_DWELL_MS);
  expect(looked).toHaveBeenCalledOnce();
  expect(clear).not.toHaveBeenCalled();
});

test("sending a prompt reads even when scrolled up", () => {
  const { clear, looked, notices } = reader({ canRead: () => false });
  notices.update({ ...unread, atEnd: false });
  notices.send();
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("clicking directly inside a blurred Pane reads once the window activates right after", () => {
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, windowActive: false });
  notices.interact();
  expect(clear).not.toHaveBeenCalled();
  notices.update(unread);
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).toHaveBeenCalledOnce();
});

test("a failed clear is reported and the next interaction tries again", async () => {
  vi.useFakeTimers();
  const { clear, onError, notices } = reader();
  clear.mockRejectedValueOnce(new Error("offline"));
  notices.update(unread);
  vi.advanceTimersByTime(READ_DWELL_MS);
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error("offline")));
  notices.interact();
  expect(clear).toHaveBeenCalledTimes(2);
});

test("manual shell read clears Host attention and manual unread stays unread without re-triggering dwell", () => {
  vi.useFakeTimers();
  const { clear, looked, notices } = reader();
  notices.update({ ...unread, notice: false, unread: false });
  vi.advanceTimersByTime(READ_DWELL_MS);
  expect(looked).not.toHaveBeenCalled();

  // Marking the already-open Pane unread does not arm dwell back.
  notices.update({ ...unread, notice: false, unread: true });
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(looked).not.toHaveBeenCalled();

  // Marking unread while a dwell timer is armed cancels the timer.
  notices.update({ ...unread, paneFocused: false });
  notices.update(unread);
  notices.cancelPending();
  vi.advanceTimersByTime(READ_DWELL_MS * 2);
  expect(clear).not.toHaveBeenCalled();
  expect(looked).not.toHaveBeenCalled();

  // Explicitly marking read from the shell clears Host attention right away.
  notices.clearNotice();
  expect(clear).toHaveBeenCalledOnce();
  expect(looked).not.toHaveBeenCalled();
});

test("isPaneInteractionKey ignores modifiers, function keys and app shortcuts", () => {
  for (const ignored of [
    { key: "Meta", metaKey: true },
    { key: "Control", ctrlKey: true },
    { key: "Shift" },
    { key: "Alt" },
    { key: "Escape" },
    { key: "Tab" },
    { key: "F5" },
    { key: "k", metaKey: true },
    { key: "2", metaKey: true },
    { key: "w", metaKey: true },
    { key: "c", ctrlKey: true },
    { key: "ArrowLeft", altKey: true },
  ]) {
    expect(isPaneInteractionKey(ignored)).toBe(false);
  }
  for (const accepted of [
    { key: "a" },
    { key: "Enter" },
    { key: "Backspace" },
    { key: " " },
    { key: "ArrowDown" },
    { key: "PageDown" },
  ]) {
    expect(isPaneInteractionKey(accepted)).toBe(true);
  }
});
