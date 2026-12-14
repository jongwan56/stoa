// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  CLIENT_ID_KEY,
  clearUserStorage,
  INSTALLATION_ID_KEY,
  SIDEBAR_WIDTH_KEY,
} from "./browser-storage";
import { clientId } from "./ids";
import { MUTATION_OUTBOX_KEY } from "./mutation-outbox";
import { installationId } from "./native-push";
import { NAVIGATION_STORAGE_KEY } from "./navigation-persistence";

/** An IndexedDB factory whose deletes finish as the given outcome. */
function databases(
  names: string[] | null,
  outcome: (name: string) => "success" | "blocked" | "never" = () => "success",
) {
  const deleted: string[] = [];
  const factory = {
    ...(names ? { databases: async () => names.map((name) => ({ name, version: 1 })) } : {}),
    deleteDatabase(name: string) {
      deleted.push(name);
      const request: Record<string, (() => void) | null> = {
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      const result = outcome(name);
      if (result !== "never")
        setTimeout(() => (result === "success" ? request.onsuccess : request.onblocked)?.(), 0);
      return request;
    },
  };
  return { factory, deleted };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("logout clears the person's browser state and keeps the device's own keys", async () => {
  const device = clientId();
  const installation = installationId();
  localStorage.setItem(SIDEBAR_WIDTH_KEY, "320");
  for (const key of [
    MUTATION_OUTBOX_KEY,
    NAVIGATION_STORAGE_KEY,
    "stoa.desktopNotificationCursor",
    "stoa.pane.recent-agent",
    "stoa-drafts",
    "@stoa:create-agent-preferences",
  ])
    localStorage.setItem(key, "person data");
  sessionStorage.setItem("anything", "person data");
  const { factory, deleted } = databases(["stoa-attachment-bytes", "another-database"], (name) =>
    name === "stoa-project-icon-cache" ? "blocked" : "success",
  );
  vi.stubGlobal("indexedDB", factory);

  await clearUserStorage();

  expect(
    Object.fromEntries(
      Array.from({ length: localStorage.length }, (_, index) => {
        const key = localStorage.key(index) ?? "";
        return [key, localStorage.getItem(key)];
      }),
    ),
  ).toEqual({
    [SIDEBAR_WIDTH_KEY]: "320",
    [CLIENT_ID_KEY]: device,
    [INSTALLATION_ID_KEY]: installation,
  });
  expect(sessionStorage.length).toBe(0);
  expect(deleted.sort()).toEqual([
    "another-database",
    "stoa-attachment-bytes",
    "stoa-project-icon-cache",
  ]);
  // The device keys are the ones their modules read.
  expect(clientId()).toBe(device);
  expect(installationId()).toBe(installation);
});

test("deletes the known the Host databases where they cannot be listed and never waits forever", async () => {
  vi.useFakeTimers();
  const { factory, deleted } = databases(null, () => "never");
  vi.stubGlobal("indexedDB", factory);
  let done = false;
  const cleared = clearUserStorage(2_000).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await cleared;
  expect(deleted.sort()).toEqual(["stoa-attachment-bytes", "stoa-project-icon-cache"]);
});
