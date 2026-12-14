import { afterEach, expect, test, vi } from "vitest";
import {
  readInventory,
  registerInventory,
  registerInventorySize,
  serializedSize,
} from "./memory-inventory";

afterEach(() => {
  vi.useRealTimers();
});

test("the inventory reads every registered kind and leaves out a failing one", () => {
  registerInventory("test.count", () => 3);
  registerInventory("test.failing", () => {
    throw new Error("unreadable");
  });
  const values = readInventory();
  expect(values.get("test.count")).toBe(3);
  expect(values.has("test.failing")).toBe(false);
});

test("an expensive size is read again only every five minutes", () => {
  vi.useFakeTimers();
  let reads = 0;
  registerInventorySize("test.bytes", () => {
    reads++;
    return serializedSize({ text: "x".repeat(reads) });
  });
  const first = readInventory().get("test.bytes");
  vi.advanceTimersByTime(4 * 60_000);
  expect(readInventory().get("test.bytes")).toBe(first);
  vi.advanceTimersByTime(60_000 + 1);
  expect(readInventory().get("test.bytes")).toBeGreaterThan(first ?? 0);
  expect(reads).toBe(2);
});
