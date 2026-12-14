import { expect, test } from "vitest";
import type { InstallSessionSummary } from "./api";
import { equalInstallSessions } from "./install-sessions";

const pending: InstallSessionSummary = {
  userCode: "ABCD-1234",
  hostname: "host",
  platform: "darwin",
  architecture: "arm64",
  daemonVersion: "0.2.33",
  expiresAt: "2026-09-02T10:00:00Z",
  existingDaemonId: "01900000-0000-7000-8000-000000000001",
};

test("compares every user-visible install-session field", () => {
  expect(equalInstallSessions([], [])).toBe(true);
  expect(equalInstallSessions([pending], [{ ...pending }])).toBe(true);
  expect(equalInstallSessions([pending], [{ ...pending, hostname: "other" }])).toBe(false);
  expect(equalInstallSessions([pending], [{ ...pending, expiresAt: "later" }])).toBe(false);
});
