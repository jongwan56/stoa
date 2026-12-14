import { afterEach, describe, expect, test } from "bun:test";
import { importRootKey } from "../../apps/web/src/e2e/crypto";
import type { HostValueWriter } from "../../apps/web/src/e2e/stored-values";
import { openValue } from "../../apps/web/src/e2e/values";
import { PROTOCOL_MAJOR } from "../../apps/web/src/generated/protocol";
import { validateStoredMutationRequest } from "../../apps/web/src/generated/protocol-validators";
import type { StoredMutationRequest } from "../../apps/web/src/generated/v3-stored-mutation.schema";
import { parseSeedScenario, type SeedFetch, seedPlaygroundWithApi } from "./seed";

function jsonResponse(body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

const daemonId = "00000000-0000-7000-8000-000000000001";

async function readMutation(body: unknown, key: HostValueWriter) {
  if (!validateStoredMutationRequest(body)) {
    throw new Error(
      `Invalid seed mutation: ${JSON.stringify(validateStoredMutationRequest.errors)}`,
    );
  }
  const { command } = body as StoredMutationRequest;
  if (!("name" in command)) return command;
  if (!command.name) throw new Error("Seed mutation omitted the sealed name");
  const purpose =
    command.type === "workspaceCreate" || command.type === "workspaceRename"
      ? "workspace.name"
      : "tab.name";
  return {
    ...command,
    name: await openValue(key.root, key.daemonId, key.generation, purpose, command.name),
  };
}

function statusServer() {
  const { promise: connected, resolve } = Promise.withResolvers<Bun.ServerWebSocket<undefined>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return;
      return new Response("Expected WebSocket upgrade", { status: 400 });
    },
    websocket: {
      message(socket: Bun.ServerWebSocket<undefined>) {
        socket.send(
          JSON.stringify({ type: "welcome", protocolMajor: PROTOCOL_MAJOR, sequence: 0 }),
        );
        resolve(socket);
      },
    },
  });
  return { server, connected };
}

describe("playground seed", () => {
  let status: ReturnType<typeof statusServer>;

  afterEach(() => status?.server.stop(true));
  test("parses valid scenarios and rejects unknown names", () => {
    expect(parseSeedScenario("workspace")).toBe("workspace");
    expect(parseSeedScenario("multi")).toBe("multi");
    expect(() => parseSeedScenario("unknown")).toThrow(/unknown --seed scenario/);
  });

  test("seeds workspace scenario via a ready Host, mutations, and the device invite", async () => {
    status = statusServer();
    const { promise: bootstrapRequested, resolve: onBootstrap } = Promise.withResolvers<void>();
    const calls: { path: string; origin: string | null; cookie: string | null }[] = [];
    const hostKey = { root: await importRootKey(new Uint8Array(32)), generation: 1, daemonId };
    const commands: Awaited<ReturnType<typeof readMutation>>[] = [];
    const gitConversions: string[] = [];
    let nextId = 1;
    const fakeFetch: SeedFetch = async (input, init) => {
      const url = typeof input === "string" ? new URL(input) : input;
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({
        path: url.pathname,
        origin: headers.get("origin"),
        cookie: headers.get("cookie"),
      });
      if (url.pathname === "/api/bootstrap") {
        onBootstrap();
        return jsonResponse({ daemons: [{ id: daemonId, status: "reconnecting" }] });
      }
      if (url.pathname === "/api/mutations") {
        commands.push(await readMutation(body, hostKey));
        return jsonResponse({ status: "applied", sequence: calls.length, revisions: [] });
      }
      throw new Error(`unexpected request: ${url.pathname}`);
    };

    const seeded = seedPlaygroundWithApi("workspace", {
      serverUrl: status.server.url.href,
      origin: "http://127.0.0.1:5173",
      daemonId,
      hostKey,
      cookie: "stoa_device=seed-token",
      openGitPane: async (paneId) => {
        expect(commands.at(-1)).toMatchObject({
          type: "tabSplitPane",
          newPaneId: paneId,
          content: { structure: { type: "terminal" }, sealed: null },
        });
        gitConversions.push(paneId);
      },
      invite: async () => ({
        code: "ABCDE-FGHJK",
        url: "https://example.test/pair/ABCDE-FGHJK#seed",
        expiresAt: "2026-01-15T10:40:00.000Z",
      }),
      fetchImpl: fakeFetch,
      uuid: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`,
    });

    const socket = await status.connected;
    await bootstrapRequested;
    expect(calls.map((call) => call.path)).toEqual(["/api/bootstrap"]);
    socket.send(JSON.stringify({ type: "daemonStatus", daemonId, status: "online" }));
    const result = await seeded;

    expect(result.workspaces).toHaveLength(1);
    expect(result.workspaces[0]?.tabs).toHaveLength(2);
    expect(result.workspaces[0]?.tabs[0]?.paneIds).toHaveLength(2);
    expect(result.invite.code).toBe("ABCDE-FGHJK");
    expect(result.collaboratorInvite).toBeUndefined();
    expect(calls.every((call) => call.origin === "http://127.0.0.1:5173")).toBe(true);
    expect(calls.every((call) => call.cookie === "stoa_device=seed-token")).toBe(true);
    expect(commands.map(({ type }) => type)).toEqual([
      "workspaceCreate",
      "tabRename",
      "tabSplitPane",
      "tabCreate",
    ]);
    expect(commands[0]).toMatchObject({ type: "workspaceCreate", name: "Playground" });
    expect(commands[1]).toMatchObject({ type: "tabRename", name: "Sandbox" });
    expect(commands[3]).toMatchObject({
      type: "tabCreate",
      name: "Terminal",
      content: { structure: { type: "terminal" }, sealed: null },
    });
    expect(gitConversions).toHaveLength(1);
    expect(gitConversions[0]).toBe(result.workspaces[0]?.tabs[0]?.paneIds[1]);
  });

  test("seeds multi scenario with a second Workspace and collaborator Host invite", async () => {
    status = statusServer();
    const inviteBodies: unknown[] = [];
    const hostKey = { root: await importRootKey(new Uint8Array(32)), generation: 1, daemonId };
    const commands: Awaited<ReturnType<typeof readMutation>>[] = [];
    const fakeFetch: SeedFetch = async (input, init) => {
      const url = typeof input === "string" ? new URL(input) : input;
      if (url.pathname === "/api/bootstrap") {
        return jsonResponse({ daemons: [{ id: daemonId, status: "online" }] });
      }
      if (url.pathname === "/api/mutations") {
        commands.push(await readMutation(JSON.parse(String(init?.body)), hostKey));
        return jsonResponse({ status: "applied", sequence: 1, revisions: [] });
      }
      throw new Error(`unexpected request: ${url.pathname}`);
    };

    const result = await seedPlaygroundWithApi("multi", {
      serverUrl: status.server.url.href,
      origin: "http://127.0.0.1:5173",
      daemonId,
      hostKey,
      cookie: "stoa_device=multi-token",
      openGitPane: async () => {},
      invite: async (kind) => {
        inviteBodies.push(kind);
        const code = kind === "device" ? "OWN11-22222" : "TEAM3-44444";
        return {
          code,
          url: `https://example.test/pair/${code}#seed`,
          expiresAt: "2026-01-15T10:40:00.000Z",
        };
      },
      fetchImpl: fakeFetch,
    });

    expect(result.workspaces.map((ws) => ws.name)).toEqual(["Playground", "Review"]);
    expect(commands.slice(-3)).toMatchObject([
      { type: "workspaceCreate", name: "Review" },
      { type: "tabRename", name: "Shell" },
      { type: "tabSplitPane", axis: "vertical", content: { structure: { type: "terminal" } } },
    ]);
    expect(result.invite.code).toBe("OWN11-22222");
    expect(result.collaboratorInvite?.code).toBe("TEAM3-44444");
    expect(inviteBodies).toEqual(["device", "daemon"]);
  });
});
