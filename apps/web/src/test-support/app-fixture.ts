/**
 * Fixtures and module mocks shared by the App navigation suites. Each suite loads this module
 * through `vi.hoisted` and passes these factories to its own `vi.mock` calls, so it runs before
 * the modules it replaces are imported and must not import any of them.
 */
import { vi } from "vitest";
import { wireFixture } from "../agent-test-fixtures";
import type * as ApiModule from "../api";
import type * as BrowserStorageModule from "../browser-storage";
import type { LayoutNode } from "../generated/v3-mutation.schema";
import type * as VersionsModule from "../versions";

type ImportOriginal = <T>() => Promise<T>;

/** The Panes of Tab 1 in the next bootstrap; the harness resets it before each test. */
export const apiFixture = { primaryPaneIds: ["p1"] };

// jsdom cannot navigate; logout tests observe the reload request.
export async function mockBrowserStorage(importOriginal: ImportOriginal) {
  return { ...(await importOriginal<typeof BrowserStorageModule>()), reloadPage: vi.fn() };
}

export async function mockVersions(importOriginal: ImportOriginal) {
  return {
    ...(await importOriginal<typeof VersionsModule>()),
    deployedVersions: () => ({
      versions: () => null,
      sync: { connected: () => {}, changed: () => {} },
    }),
  };
}

// Network schema validation is covered by protocol.test.ts; these tests exercise UI lifetime.
export function mockProtocolValidators() {
  return {
    validateServerMessage: () => true,
    validateMutationRequest: () => true,
  };
}

export async function mockApi(importOriginal: ImportOriginal) {
  return {
    ...(await importOriginal<typeof ApiModule>()),
    api: {
      authStatus: vi.fn(async () => ({
        authenticated: true,
        device: {
          id: "device-1",
          name: "Test",
          kind: "device",
          createdAt: "2026-11-08T14:00:00.000Z",
          lastActiveAt: "2026-11-08T14:00:00.000Z",
          current: true,
          own: true,
        },
      })),
      bootstrap: vi.fn(async () => ({
        sequence: 1,
        workspaceIndex: { revision: 0, workspaceIds: ["w1", "w2"] },
        daemons: [{ id: "d1", name: "Host", revision: 0, status: "online" }],
        workspaces: [
          { id: "w1", daemonId: "d1", name: "Workspace A", revision: 0, tabIds: ["t1", "t2"] },
          { id: "w2", daemonId: "d1", name: "Workspace B", revision: 0, tabIds: ["t3"] },
        ],
        tabs: [1, 2, 3].map((i) => {
          const paneIds = i === 1 ? apiFixture.primaryPaneIds : [`p${i}`];
          return {
            id: `t${i}`,
            workspaceId: i === 3 ? "w2" : "w1",
            name: `Tab ${i}`,
            revision: 0,
            layout: paneIds.slice(1).reduce<LayoutNode>(
              (first, paneId) => ({
                type: "split",
                axis: "horizontal",
                ratio: 5000,
                first,
                second: { type: "leaf", paneId },
              }),
              { type: "leaf", paneId: paneIds[0] ?? `p${i}` },
            ),
            panes: Object.fromEntries(
              paneIds.map((paneId) => [
                paneId,
                { id: paneId, content: { type: "rootAgent", provider: "codex" } },
              ]),
            ),
          };
        }),
        // The Host reports Codex, Claude and a Grok it was given; Copilot is not installed.
        hostAgents: [
          {
            daemonId: "d1",
            inventory: {
              agents: [
                { id: "codex", label: "Codex", enabled: true, available: true, custom: false },
                { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
                { id: "copilot", label: "Copilot", enabled: true, available: false, custom: false },
                {
                  id: "grok",
                  label: "Grok",
                  enabled: true,
                  available: true,
                  custom: true,
                  command: ["grok", "agent", "stdio"],
                },
              ],
            },
          },
        ],
      })),
      pendingInstalls: vi.fn(async () => []),
      closedItems: vi.fn(async () => []),
      agentSearch: vi.fn(async () => ({ panes: [] })),
      closedItemSearch: vi.fn(async () => ({ items: [] })),
      accessActivity: vi.fn(async () => undefined),
      accessDevices: vi.fn(async () => ({ devices: [] })),
      setPaneNotifications: vi.fn(async (paneId: string, notifications: "all" | "questions") => ({
        paneId,
        state: "idle",
        pendingQuestion: false,
        read: false,
        notifications,
      })),
      logout: vi.fn(async () => ({ authenticated: false })),
      appHandoff: vi.fn(async () => ({
        appLinkOrigin: "https://app-links.example",
        urlScheme: "stoa",
      })),
      // Most tests inspect commands only. Consistency tests supply their actual committed cursor.
      mutationResult: vi.fn(async () => null),
      mutate: vi.fn(async () => ({ status: "applied", sequence: 1, revisions: [] })),
    },
  };
}

/** Opens a "sealed" runtime report that `sealedRuntimeReport` wrote as plain JSON. */
export function mockSealedRuntime() {
  return {
    openSealedRuntime: async (_daemonId: string, sealed: string) => JSON.parse(sealed),
  };
}

/** A control message carrying a Host's runtime report, for `mockSealedRuntime` to open. */
export function sealedRuntimeReport(daemonId: string, purpose: string, clear: unknown) {
  return { type: "sealedRuntime", daemonId, sealed: JSON.stringify({ purpose, clear }) };
}

// These fixtures model each Pane's logical socket; physical multiplexing is
// covered by agent-relay.test.ts and the Server websocket integration test.
export function mockAgentDirect() {
  return {
    warmDirectAgent: () => () => {},
    deferDirectAgent: () => {},
    warmAgentRelay: () => () => {},
    openAgentSocket: (paneId: string) => new Socket(`ws://localhost/ws/agent/${paneId}`),
  };
}

/** Both the control socket and every Pane's Agent socket. */
export class Socket extends EventTarget {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public url: string | URL) {
    super();
    Socket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
    this.onopen?.();
  }
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
    this.onclose?.();
  }
  receive(value: unknown, reset = true) {
    const event = new MessageEvent("message", { data: JSON.stringify(wireFixture(value, reset)) });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }
}
