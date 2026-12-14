// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { describe, expect, test, vi } from "vitest";
import { hostVersion } from "./components/version-info";
import {
  announceHostUpgrades,
  deployedVersions,
  equalVersions,
  hostMaintenanceLabel,
  hostUpdateNote,
  outdatedTerminalHost,
  parseVersions,
  WEB_BUILD,
  webBuildChanged,
} from "./versions";
import { parseBuild } from "./web-build";

describe("version notices", () => {
  test("compares deployed web identity, including rollback, without guessing unknown commits", () => {
    expect(
      webBuildChanged({ version: "1.0.0", commit: "a" }, { version: "1.0.0", commit: "b" }),
    ).toBe(true);
    expect(
      webBuildChanged({ version: "1.0.0", commit: "a" }, { version: "1.0.0", commit: "a" }),
    ).toBe(false);
    expect(webBuildChanged({ version: "1.0.0", commit: null }, null)).toBe(false);
    expect(
      webBuildChanged({ version: "unknown", commit: null }, { version: "1.0.0", commit: "a" }),
    ).toBe(false);
  });
  test("rejects malformed version responses", () => {
    expect(parseVersions({})).toBeNull();
    expect(
      parseVersions({
        server: { version: "1", commit: null },
        web: null,
        latestDaemon: null,
        daemons: { a: { version: "1", update: "fake" } },
      }),
    ).toBeNull();
  });
  test("keeps equivalent polling responses referentially stable", () => {
    const versions = parseVersions({
      server: { version: "1", commit: "a" },
      web: { version: "1", commit: "a" },
      latestDaemon: { version: "2", checkedAt: 10 },
      daemons: {},
    });
    expect(equalVersions(versions, structuredClone(versions))).toBe(true);
    expect(
      equalVersions(
        versions,
        versions && { ...versions, server: { ...versions.server, commit: "b" } },
      ),
    ).toBe(false);
  });
  test("ignores Host key order in otherwise equivalent version polls", () => {
    const host = {
      version: "1",
      update: "current" as const,
      maintenance: null,
      activity: { activeAgents: 0, terminals: 0 },
      hosts: [],
    };
    const base = {
      server: { version: "1", commit: "a" },
      web: null,
      latestDaemon: null,
    };
    expect(
      equalVersions(
        { ...base, daemons: { mac: host, wsl: host } },
        { ...base, daemons: { wsl: host, mac: host } },
      ),
    ).toBe(true);
  });
  test("accepts maintenance capability, activity, and progress state", () => {
    expect(
      parseVersions({
        server: { version: "1", commit: null },
        web: null,
        latestDaemon: { version: "2", checkedAt: 10 },
        daemons: {
          a: {
            version: "1",
            update: "available",
            activity: { activeAgents: 2, terminals: 3 },
            maintenance: {
              operationId: "operation",
              action: "upgrade",
              state: "running",
              phase: "building",
              detail: null,
              summary: "상태",
              targetVersion: "2",
              startedAt: 10,
              updatedAt: 11,
            },
          },
        },
      })?.daemons.a?.maintenance?.phase,
    ).toBe("building");
  });
  test("names a Host's running maintenance and why it may not know a request", () => {
    const versions = (daemon: Record<string, unknown>) =>
      parseVersions({
        server: { version: "1", commit: null },
        web: null,
        latestDaemon: { version: "0.2.316", checkedAt: 10 },
        daemons: {
          a: {
            version: "0.2.315",
            update: "available",
            activity: { activeAgents: 0, terminals: 0 },
            maintenance: null,
            ...daemon,
          },
        },
      });
    const upgrading = versions({
      maintenance: {
        operationId: "operation",
        action: "upgrade",
        state: "running",
        phase: "applying",
        detail: null,
        summary: "상태",
        targetVersion: "0.2.316",
        startedAt: 10,
        updatedAt: 11,
      },
    });
    expect(hostMaintenanceLabel(upgrading, "a")).toBe("업데이트 중");
    const recovering = versions({
      version: "0.2.316",
      update: "current",
      maintenance: upgrading?.daemons.a?.maintenance,
    });
    expect(hostMaintenanceLabel(recovering, "a")).toBe("세션 복구 중");
    expect(hostUpdateNote(upgrading, "a")).toBe(
      "Host의 Stoa를 업데이트하는 중입니다(0.2.315 → 0.2.316). 끝나면 다시 시도해 주세요.",
    );
    expect(hostMaintenanceLabel(versions({}), "a")).toBeNull();
    expect(hostUpdateNote(versions({}), "a")).toBe(
      "Host의 Stoa가 최신 버전이 아닙니다(0.2.315, 최신 0.2.316). 곧 자동으로 업데이트됩니다.",
    );
    expect(hostUpdateNote(versions({ version: "0.2.316", update: "current" }), "a")).toBeNull();
    expect(hostUpdateNote(versions({}), "b")).toBeNull();
  });

  test("announces a new Stoa on the Host on screen once, and nothing for another Host", () => {
    const daemonId = signal<string | null>("a");
    const reported = signal<Record<string, string | null>>({ a: "0.2.315", b: "0.2.300" });
    const upgrading = signal<string | null>(null);
    const announced: string[] = [];
    const versions = () =>
      parseVersions({
        server: { version: "1", commit: null },
        web: null,
        latestDaemon: null,
        daemons: Object.fromEntries(
          Object.entries(reported()).map(([id, version]) => [
            id,
            {
              version,
              update: "unknown",
              activity: { activeAgents: 0, terminals: 0 },
              maintenance:
                upgrading() === id
                  ? {
                      operationId: "operation",
                      action: "upgrade",
                      state: "running",
                      phase: "applying",
                      detail: null,
                      summary: "상태",
                      targetVersion: "0.2.316",
                      startedAt: 10,
                      updatedAt: 11,
                    }
                  : null,
            },
          ]),
        ),
      });
    announceHostUpgrades(daemonId, versions, (id, version) => announced.push(`${id} ${version}`));
    reported.set({ a: null, b: "0.2.300" });
    // The new Daemon reports its version while it still recovers its sessions.
    upgrading.set("a");
    reported.set({ a: "0.2.316", b: "0.2.300" });
    expect(announced).toEqual([]);
    upgrading.set(null);
    reported.set({ a: "0.2.316", b: "0.2.300" });
    daemonId.set("b");
    reported.set({ a: "0.2.316", b: "0.2.301" });
    expect(announced).toEqual(["a 0.2.316", "b 0.2.301"]);
  });

  test("accepts targeted host restart maintenance actions and detects outdated Terminal Host", () => {
    const parsed = parseVersions({
      server: { version: "1", commit: null },
      web: null,
      latestDaemon: { version: "2", checkedAt: 10 },
      daemons: {
        a: {
          version: "2",
          update: "current",
          activity: { activeAgents: 1, terminals: 2 },
          maintenance: {
            operationId: "operation-2",
            action: "restartTerminalHost",
            state: "running",
            phase: "restarting",
            detail: null,
            summary: "상태",
            targetVersion: null,
            startedAt: 10,
            updatedAt: 11,
          },
          hosts: [{ kind: "terminal", generation: 7, targetGeneration: 8, update: "deferred" }],
        },
      },
    });
    expect(parsed?.daemons.a?.maintenance?.action).toBe("restartTerminalHost");
    expect(outdatedTerminalHost(parsed, "a")).toEqual({
      generation: 7,
      targetGeneration: 8,
      terminals: 2,
      maintenanceRunning: true,
    });
  });
  test("missing Host observation is unknown", () => {
    expect(hostVersion(null, { id: "a", name: "Host", status: "offline" }).update).toBe("unknown");
  });
});

test("the loaded build carries the real workspace version in tests and bundles", () => {
  expect(WEB_BUILD.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(WEB_BUILD.version).not.toBe("unknown");
});

test("builds that state what they serve are compared by that alone", () => {
  const loaded = { version: "1.0.0", commit: "a", fingerprint: "same" };
  // A release that only changed the Server: new version and commit, the same Web.
  expect(webBuildChanged(loaded, { version: "1.0.1", commit: "b", fingerprint: "same" })).toBe(
    false,
  );
  expect(webBuildChanged(loaded, { version: "1.0.0", commit: "a", fingerprint: "other" })).toBe(
    true,
  );
  // Without a fingerprint on either side, the version and commit decide as before.
  expect(webBuildChanged(loaded, { version: "1.0.1", commit: "b" })).toBe(true);
  expect(webBuildChanged({ version: "1.0.0", commit: "a" }, { ...loaded, version: "1.0.1" })).toBe(
    true,
  );
});

test("a build identity is read from JSON text and keeps its fingerprint", () => {
  expect(parseBuild('{"version":"1.2.3","commit":"abc","fingerprint":"f00"}')).toEqual({
    version: "1.2.3",
    commit: "abc",
    fingerprint: "f00",
  });
  expect(parseBuild('{"version":"1.2.3","commit":null,"fingerprint":null}')).toEqual({
    version: "1.2.3",
    commit: null,
  });
  expect(parseBuild("not json").version).toBe("unknown");
  expect(parseBuild(null).version).toBe("unknown");
});

test("versions are read on events only, and a read that stalls fails instead of holding back the next", async () => {
  vi.useFakeTimers();
  const body = {
    server: { version: "1.0.0", commit: null },
    web: null,
    latestDaemon: null,
    latestAndroid: null,
    daemons: {},
  };
  let stall = false;
  const fetch = vi.fn((_path: string, init?: RequestInit) =>
    stall
      ? new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        )
      : Promise.resolve(Response.json(body)),
  );
  vi.stubGlobal("fetch", fetch);
  let reader: ReturnType<typeof deployedVersions> | null = null;
  const container = document.createElement("div");
  const unmount = mount(() => {
    reader = deployedVersions();
    return () => reader?.versions()?.server.version ?? "none";
  }, container);
  const current = () => reader as ReturnType<typeof deployedVersions> | null;
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(container.textContent).toBe("1.0.0");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetch).toHaveBeenCalledOnce();

    stall = true;
    current()?.sync.changed();
    await vi.advanceTimersByTimeAsync(10_000);
    // The stalled read failed and cleared the versions rather than keep them.
    expect(container.textContent).toBe("none");

    stall = false;
    current()?.sync.changed();
    await vi.advanceTimersByTimeAsync(0);
    expect(container.textContent).toBe("1.0.0");
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    unmount();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
