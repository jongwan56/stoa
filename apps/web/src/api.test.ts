// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, api, retryAfterSeconds, telemetryRoute } from "./api";
import { validateStoredMutationRequest } from "./generated/protocol-validators";

afterEach(() => vi.unstubAllGlobals());

test("preserves static install-session telemetry routes", () => {
  expect(telemetryRoute("/api/install-sessions/pending")).toBe("/api/install-sessions/pending");
  expect(telemetryRoute("/api/install-sessions/ABCD-1234/approve")).toBe(
    "/api/install-sessions/:id/approve",
  );
});

test("a throttled registration carries the Server's code and its Retry-After wait", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ code: "too_many_login_attempts", message: "Too many attempts" }),
          { status: 429, headers: { "Retry-After": "30", "Content-Type": "application/json" } },
        ),
    ),
  );
  const failure = await api
    .redeemAccess({ code: "WRONG-CODE0", deviceName: "Phone", remember: false }, null)
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApiError);
  expect(failure).toMatchObject({
    status: 429,
    code: "too_many_login_attempts",
    retryAfterSeconds: 30,
    message: "Too many attempts",
  });
});

test("reads Retry-After as delta-seconds or an HTTP date", () => {
  const now = Date.parse("2026-10-25T12:00:00Z");
  expect(retryAfterSeconds("120", now)).toBe(120);
  expect(retryAfterSeconds("Sun, 25 Oct 2026 12:00:42 GMT", now)).toBe(42);
  expect(retryAfterSeconds("Sun, 25 Oct 2026 11:59:00 GMT", now)).toBe(0);
  expect(retryAfterSeconds("soon", now)).toBeUndefined();
  expect(retryAfterSeconds(null, now)).toBeUndefined();
});

test("Workspace and Tab mutations send names sealed for the correct purpose", async () => {
  const { configureHostOperations } = await import("./host-operations");
  const { importRootKey } = await import("./e2e/crypto");
  const { openValue } = await import("./e2e/values");
  const enrollment = await import("./e2e/enrollment");
  const daemonId = "ba98abdc-6b62-4410-8a89-e56be3207439";
  const root = await importRootKey(new Uint8Array(32).fill(42));
  const key = vi.spyOn(enrollment, "loadRelayHostKey").mockResolvedValue({
    root,
    daemonId,
    deviceId: "fixture-device",
    generation: 1,
  });
  const restore = configureHostOperations({
    projection: () => null,
    require: () => {},
    ready: () => true,
  });
  const fetch = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json({ status: "applied", sequence: 1, revisions: [] }),
  );
  vi.stubGlobal("fetch", fetch);
  const name = "보존할 이름";
  const workspaceId = crypto.randomUUID();
  const tabId = crypto.randomUUID();
  const paneId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  try {
    for (const command of [
      {
        type: "workspaceCreate" as const,
        daemonId,
        workspaceId,
        tabId,
        paneId,
        name,
      },
      { type: "workspaceRename" as const, workspaceId, name },
      { type: "tabCreate" as const, workspaceId, tabId, paneId, name },
      { type: "tabRename" as const, tabId, name },
      {
        type: "tabMovePaneToNewTab" as const,
        workspaceId,
        sourceTabId: crypto.randomUUID(),
        tabId,
        paneId,
        name,
      },
    ]) {
      await api.mutate({
        clientId,
        mutationId: crypto.randomUUID(),
        targetDaemonId: daemonId,
        command,
      });
      const sent = JSON.parse(String(fetch.mock.calls.at(-1)?.[1].body));
      expect(
        validateStoredMutationRequest(sent),
        JSON.stringify(validateStoredMutationRequest.errors),
      ).toBe(true);
      expect(sent.command.name).toMatch(/^e1\./);
      expect(JSON.stringify(sent)).not.toContain(name);
      const purpose =
        command.type === "workspaceCreate" || command.type === "workspaceRename"
          ? "workspace.name"
          : "tab.name";
      await expect(
        openValue(root, daemonId, 1, purpose, sent.command.name),
        command.type,
      ).resolves.toBe(name);
    }
  } finally {
    restore();
    key.mockRestore();
  }
});

test("only a draft can open a separate Work Workspace", async () => {
  const { configureHostOperations } = await import("./host-operations");
  const restore = configureHostOperations({
    projection: () =>
      ({
        tabs: { tab: { panes: { source: { content: { type: "rootAgent" } } } } },
      }) as unknown as ReturnType<typeof import("./host-operations").currentHostProjection>,
    require: () => {},
    ready: () => true,
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(
      api.mutate({
        clientId: "client",
        mutationId: "mutation",
        targetDaemonId: "host",
        command: {
          type: "tabOpenWorkPane",
          tabId: "tab",
          sourcePaneId: "source",
          besidePaneId: "source",
          paneId: "work",
          newWorkspaceId: "workspace",
          newTabId: "new-tab",
          cwd: "/fixture",
          target: { kind: "file", path: "README.md" },
        },
      }),
    ).rejects.toThrow("초안만 새 워크스페이스를 열 수 있습니다.");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

test("a mismatched cookie freezes device requests from the old tab", async () => {
  const fetch = vi.fn(
    async (_path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ code: "device_changed", message: "Device changed" }), {
        status: 409,
      }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(api.logout("previous-device")).rejects.toMatchObject({ code: "device_changed" });
  expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("X-Stoa-Device")).toBe(
    "previous-device",
  );
  await expect(api.updateAccessDevice({ name: "old tab" })).rejects.toMatchObject({
    code: "device_changed",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
