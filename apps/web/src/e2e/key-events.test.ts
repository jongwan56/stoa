import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../api";
import { checkHostKeyStatus, isTransientEnrollmentFailure } from "./enrollment";
import { eventWork, hostKeysChanged, onHostKeysChanged } from "./key-events";

afterEach(() => vi.useRealTimers());

test("a connected tab makes one startup request per Host, then only refreshes changed Hosts or a reconnected socket", async () => {
  vi.useFakeTimers();
  const hosts = ["alpha", "beta"];
  const request = vi.fn(async (_host: string) => {});
  const work = new Map(
    hosts.map((host) => [
      host,
      eventWork(
        () => request(host),
        () => false,
      ),
    ]),
  );
  const apply = (id: string | null) => {
    for (const host of id ? [id] : hosts) work.get(host)?.trigger();
  };
  const stop = onHostKeysChanged(apply);
  try {
    apply(null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request.mock.calls).toEqual([["alpha"], ["beta"]]);
    hostKeysChanged("beta");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request.mock.calls).toEqual([["alpha"], ["beta"], ["beta"]]);
    hostKeysChanged(null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request.mock.calls).toEqual([["alpha"], ["beta"], ["beta"], ["alpha"], ["beta"]]);
  } finally {
    stop();
    for (const job of work.values()) job.dispose();
  }
});

test("only transient durable-work errors retry, with a capped exponential delay", async () => {
  vi.useFakeTimers();
  const times: number[] = [];
  const start = Date.now();
  const retry = new Error("temporarily unavailable");
  const job = eventWork(
    async () => {
      times.push(Date.now() - start);
      if (times.length <= 9) throw retry;
    },
    (error) => error === retry,
  );
  job.trigger();
  await vi.advanceTimersByTimeAsync(200_000);
  expect(times).toEqual([0, 500, 1500, 3500, 7500, 15500, 31500, 61500, 91500, 121500]);
  expect(vi.getTimerCount()).toBe(0);
  job.dispose();
  const permanent = vi.fn(async () => {
    throw new Error("rejected");
  });
  const denied = eventWork(permanent, (error) => error === retry);
  denied.trigger();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(permanent).toHaveBeenCalledOnce();
  denied.dispose();
});

test("a temporary key lookup error keeps the Host checking until the scheduled retry succeeds", async () => {
  vi.useFakeTimers();
  const load = vi
    .fn<() => Promise<"ready">>()
    .mockRejectedValueOnce(new ApiError("temporary outage", 503))
    .mockResolvedValue("ready");
  const status = vi.fn();
  const work = eventWork(
    async () => status(await checkHostKeyStatus(load, () => status("checking"))),
    isTransientEnrollmentFailure,
  );
  work.trigger();
  await vi.advanceTimersByTimeAsync(499);
  expect(status.mock.calls).toEqual([["checking"]]);
  expect(load).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(status.mock.calls).toEqual([["checking"], ["ready"]]);
  expect(load).toHaveBeenCalledTimes(2);
  work.dispose();
  await expect(
    checkHostKeyStatus(() => Promise.reject(new ApiError("denied", 403)), status),
  ).resolves.toBe("checkFailed");
  await expect(checkHostKeyStatus(async () => "missing", status)).resolves.toBe("missing");
  expect(status.mock.calls).toEqual([["checking"], ["ready"]]);
});
