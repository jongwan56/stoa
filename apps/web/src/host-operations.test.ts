// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import { api } from "./api";
import { configureHostOperations } from "./host-operations";
import type { Projection } from "./model";

vi.unmock("./host-operations");
vi.mock("./e2e/enrollment", () => ({
  invalidateRelayHostKey: vi.fn(),
  loadRelayHostKey: async () => ({ generation: 1, root: {} }),
}));
vi.mock("./e2e/values", () => ({
  openValue: vi.fn(),
  sealValue: async () => "e1.1.rpc.searchClosedItems.opaque",
}));

test("a ready Host A cannot authorize Host B mutations, renames, jobs, agent settings, or search", async () => {
  const project = {
    daemons: { a: { id: "a" }, b: { id: "b" } },
    workspaces: { a1: { daemonId: "a" }, b1: { daemonId: "b" } },
    tabs: { b2: { workspaceId: "b1", panes: { b3: {} } } },
  } as unknown as Projection;
  const fetch = vi.fn(
    async (_path: string, _init: RequestInit) => new Response(JSON.stringify({ items: [] })),
  );
  vi.stubGlobal("fetch", fetch);
  const reset = configureHostOperations({
    projection: () => project,
    ready: (id) => id === "a",
    require: (id) => {
      if (id !== "a") throw new Error("missing B key");
    },
  });
  try {
    await expect(
      api.mutate({
        mutationId: "m",
        clientId: "c",
        command: {
          type: "workspaceCreate",
          workspaceId: "workspace",
          daemonId: "b",
          name: "new",
          tabId: "tab",
          paneId: "pane",
        },
      }),
    ).rejects.toThrow("missing B key");
    await expect(api.renameIdentity("b3", "new", 0)).rejects.toThrow("missing B key");
    await expect(
      api.hostJobs("b", { type: "setEnabled", jobId: "job", enabled: false }),
    ).rejects.toThrow("missing B key");
    await expect(
      api.hostAgents("b", { type: "setEnabled", id: "codex", enabled: false }),
    ).rejects.toThrow("missing B key");
    await expect(api.agentSearch("b", "canary")).rejects.toThrow("missing B key");
    expect(fetch).not.toHaveBeenCalled();
    await api.closedItemSearch("canary");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/daemons/a/rpc",
      expect.objectContaining({
        body: expect.stringContaining("e1.1.rpc.searchClosedItems.opaque"),
      }),
    );
    expect(fetch.mock.calls[0]?.[1]?.body).not.toContain("canary");
  } finally {
    reset();
    vi.unstubAllGlobals();
  }
});
