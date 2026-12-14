// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { api, type InstallSessionSummary } from "../api";
import { pendingInstalls } from "./pending-installs";

afterEach(() => vi.useRealTimers());

test("pending installs are read on events only, including the Server's expiry notice", async () => {
  vi.useFakeTimers();
  const session: InstallSessionSummary = {
    architecture: "arm64",
    daemonVersion: "1.0.0",
    // A device clock far from the Server's does not decide what the list shows.
    expiresAt: "2000-01-01T00:00:00Z",
    hostname: "mac",
    platform: "macos",
    userCode: "ABCD-1234",
  };
  const request = vi.spyOn(api, "pendingInstalls").mockResolvedValue([session]);
  let installs: ReturnType<typeof pendingInstalls> | null = null;
  const container = document.createElement("div");
  const unmount = mount(() => {
    installs = pendingInstalls(() => true);
    return () => (installs?.pending() ?? []).map((item) => item.userCode).join(",");
  }, container);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(container.textContent).toBe("ABCD-1234");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(request).toHaveBeenCalledOnce();
    // The Server announces the expiry; the next read leaves the request out.
    request.mockResolvedValue([]);
    (installs as ReturnType<typeof pendingInstalls> | null)?.refreshPending();
    await vi.advanceTimersByTimeAsync(0);
    expect(container.textContent).toBe("");
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    request.mockRestore();
  }
});
