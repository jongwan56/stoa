// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentFixtureSocket } from "../components/agent-fixture";
import { PANES } from "./demo-data";
import { demoPaneSources } from "./demo-sources";

beforeEach(() => {
  vi.useFakeTimers();
  // The fixture Host draws a sample image, which jsdom cannot.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA==");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Opens a demo Agent Pane's connection, as the Pane does when it shows or moves. */
const open = demoPaneSources().agentSocket as unknown as (paneId: string) => AgentFixtureSocket;

const provider = (method: string, args: unknown[]) =>
  JSON.stringify({
    type: "providerAction",
    attachmentId: "attachment",
    operationId: crypto.randomUUID(),
    paneId: PANES.upgradeAgent,
    sequence: 1,
    action: { type: "provider", method, args },
  });

const state = (socket: AgentFixtureSocket) => socket.snapshotValue().snapshot.providerState;

test("a demo agent's session outlives its connection, as a Host's does", () => {
  const first = open(PANES.upgradeAgent);
  expect(state(first).pendingPermissions.map((request) => request.id)).toEqual([
    "time-zone-question",
  ]);
  first.send(provider("respond", ["time-zone-question", { behavior: "allow" }]));
  first.send(provider("send", [{ text: "Thanks" }, "client-message"]));
  first.close();
  // The Pane reconnects, as moving it to another Tab or undoing its close does.
  const second = open(PANES.upgradeAgent);
  expect(state(second).pendingPermissions).toEqual([]);
  expect(state(second).lifecycle).toBe("running");
  vi.runAllTimers();
  expect(state(second).lifecycle).toBe("idle");
  second.send(provider("send", [{ text: "Again" }, "client-message-2"]));
  vi.runAllTimers();
  const turns = state(second)
    .timeline.rows.filter((row) => row.item.type === "user_message")
    .map((row) => row.turnId);
  expect(turns.length).toBeGreaterThanOrEqual(2);
  expect(new Set(turns).size).toBe(turns.length);
});
