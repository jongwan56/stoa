import { expect, test } from "vitest";
import { RECONNECT_STEADY_MS, ReconnectBackoff } from "./reconnect-backoff";

test("keeps the first interval, then backs off, and resets only after recovery", () => {
  const backoff = new ReconnectBackoff(500, 10_000);
  const steady = RECONNECT_STEADY_MS / 500;
  for (let attempt = 0; attempt < steady; attempt += 1) expect(backoff.next()).toBe(500);
  expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([1_000, 2_000, 4_000]);
  for (let index = 0; index < 10; index += 1) backoff.next();
  expect(backoff.next()).toBe(10_000);
  backoff.reset();
  expect(backoff.next()).toBe(500);
});

test("backs off from the first failure when there is no steady period", () => {
  const backoff = new ReconnectBackoff(500, 10_000, 0);
  expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([500, 1_000, 2_000]);
});
