import { persisted, type StoredFormat } from "@stoa/agent-core/persisted";
import { effect, root } from "@stoa/view/reactive";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const count: StoredFormat<number> = {
  read: (stored) => (typeof stored === "number" ? stored : 0),
  write: (value) => value,
};

beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());

test("starts from the stored value and saves each change", () => {
  localStorage.setItem("count", "4");
  const value = persisted("count", count);
  expect(value()).toBe(4);
  value.update((current) => current + 1);
  expect(localStorage.getItem("count")).toBe("5");
});

test("an equal value writes nothing and wakes no reader", () => {
  const value = persisted("count", count);
  const seen: number[] = [];
  const stop = root((dispose) => {
    effect(() => {
      seen.push(value());
    });
    return dispose;
  });
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  value.set(0);
  expect(setItem).not.toHaveBeenCalled();
  value.set(2);
  expect(seen).toEqual([0, 2]);
  stop();
  setItem.mockRestore();
});

test("a delayed format saves the last of several changes once, or at once when flushed", () => {
  vi.useFakeTimers();
  const value = persisted("count", { ...count, delay: 200 });
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  value.set(1);
  value.set(2);
  expect(localStorage.getItem("count")).toBeNull();
  vi.advanceTimersByTime(200);
  expect(setItem).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("count")).toBe("2");

  value.set(3);
  value.flush();
  expect(localStorage.getItem("count")).toBe("3");
  vi.advanceTimersByTime(200);
  expect(setItem).toHaveBeenCalledTimes(2);
  setItem.mockRestore();
});

test("a waiting change is saved when the page is hidden or left", () => {
  vi.useFakeTimers();
  const value = persisted("count", { ...count, delay: 200 });
  value.set(7);
  window.dispatchEvent(new Event("pagehide"));
  expect(localStorage.getItem("count")).toBe("7");
});

test("what does not read as JSON is read as absent and left alone", () => {
  localStorage.setItem("count", "{");
  expect(persisted("count", count)()).toBe(0);
  expect(localStorage.getItem("count")).toBe("{");
});

test("storage that refuses to save keeps the value in memory", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  const value = persisted("count", count);
  value.set(3);
  expect(value()).toBe(3);
  expect(warn).toHaveBeenCalledOnce();
  setItem.mockRestore();
  warn.mockRestore();
});
