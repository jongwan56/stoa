// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { SequentialReader } from "./sequential-reader";

vi.mock("./telemetry", () => ({ recordTelemetry: vi.fn(), errorFingerprint: () => ({}) }));

afterEach(() => {
  vi.useRealTimers();
});

test("reads only when asked, never again on a clock, even after a failure", async () => {
  vi.useFakeTimers();
  const load = vi
    .fn<() => Promise<number>>()
    .mockResolvedValueOnce(42)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(42);
  const onValue = vi.fn();
  const onFailure = vi.fn();
  const reader = new SequentialReader({
    name: "test",
    load,
    onValue,
    onFailure,
    equals: (a, b) => a === b,
    enabled: () => true,
  });
  reader.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(onValue).toHaveBeenCalledTimes(1);
  reader.refresh();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(load).toHaveBeenCalledTimes(2);
  expect(onFailure).toHaveBeenCalledOnce();
  // The value the failure cleared is published again, though equal to the last one read.
  reader.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(onValue).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(load).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("a request during a read reads once more after it", async () => {
  let resolve: ((value: number) => void) | undefined;
  const load = vi.fn(
    () =>
      new Promise<number>((done) => {
        resolve = done;
      }),
  );
  const reader = new SequentialReader({
    name: "test",
    load,
    onValue: () => {},
    enabled: () => true,
  });
  reader.refresh();
  reader.refresh();
  reader.refresh();
  expect(load).toHaveBeenCalledTimes(1);
  resolve?.(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(2);
  reader.stop();
});

test("does not publish an equal result, and reads nothing while disabled", async () => {
  let enabled = true;
  const load = vi.fn(async () => [{ id: 1 }]);
  const onValue = vi.fn();
  const reader = new SequentialReader<{ id: number }[]>({
    name: "test",
    load,
    onValue,
    equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
    enabled: () => enabled,
  });
  reader.refresh();
  await vi.waitFor(() => expect(onValue).toHaveBeenCalledOnce());
  reader.refresh();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(onValue).toHaveBeenCalledOnce();
  enabled = false;
  reader.refresh();
  expect(load).toHaveBeenCalledTimes(2);
});
