import { mount } from "@stoa/view";
import { expect, vi } from "vitest";
import { App } from "../App";
import { api, type ClosedItemSummary, type InstallSessionSummary } from "../api";
import { clearUserStorage } from "../browser-storage";
import { COMPACT_LAYOUT_QUERY } from "../compact-layout";
import { importRootKey } from "../e2e/crypto";
import * as enrollment from "../e2e/enrollment";
import { keyStore } from "../e2e/key-store";
import { sealPaneContent } from "../e2e/stored-state";
import { sealName, sealProfile } from "../e2e/stored-values";
import { sealValue } from "../e2e/values";
import { PROTOCOL_MAJOR } from "../generated/protocol";
import type { BootstrapSnapshot } from "../generated/v3-bootstrap.schema";
import type { LayoutNode } from "../generated/v3-mutation.schema";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import { act } from "../test-support/act";

// Shared jsdom harness for tests that render the whole App against a stubbed HTTP/WebSocket
// Server boundary (`stubBrowser` + `stubServer`), exercising real `api.ts`, `versions.ts`,
// protocol validators and relay modules without per-file module mocks for them.

export type FixturePane = Tab["panes"][string];

export const fixtureId = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

export const HOST_ID = fixtureId(1);
export const W1 = fixtureId(11);
export const W2 = fixtureId(12);
export const W3 = fixtureId(13);
export const W4 = fixtureId(14);
export const T1 = fixtureId(21);
export const T2 = fixtureId(22);
export const T3 = fixtureId(23);
export const T9 = fixtureId(29);
export const T10 = fixtureId(210);
export const T11 = fixtureId(211);
export const T12 = fixtureId(212);
export const T13 = fixtureId(213);
export const T14 = fixtureId(214);
export const P0 = fixtureId(30);
export const P1 = fixtureId(31);
export const P2 = fixtureId(32);
export const P3 = fixtureId(33);
export const P4 = fixtureId(34);
export const P7 = fixtureId(37);
export const P8 = fixtureId(38);
export const P9 = fixtureId(39);
export const P11 = fixtureId(311);
export const P12 = fixtureId(312);
export const P13 = fixtureId(313);
export const P14 = fixtureId(314);

export interface StubServer {
  snapshot: BootstrapSnapshot | null;
  snapshotGeneration?: number;
  pendingInstalls: InstallSessionSummary[];
  closedItems: ClosedItemSummary[];
}

/** Stubs the Server HTTP boundary via `globalThis.fetch` and attaches transparent spies to
 * `api` methods so real `api.ts`, `versions.ts`, and protocol validators execute end to end. */
export function stubServer(initial: Partial<StubServer> = {}): StubServer {
  vi.spyOn(enrollment, "resumeKeyInvitation").mockResolvedValue(undefined);
  vi.spyOn(enrollment, "loadDeviceSession").mockImplementation(async () => ({
    status: await api.authStatus(),
    keyLost: false,
  }));
  vi.spyOn(enrollment, "signOutDevice").mockImplementation(async (_device, before, signedOut) => {
    await before();
    signedOut(await api.logout(_device));
    await clearUserStorage();
    return true;
  });
  vi.spyOn(enrollment, "syncHostKeys").mockResolvedValue("ready");
  const key = importRootKey(new Uint8Array(32).fill(29));
  const deviceId = fixtureId(2);
  const generation = 1;
  vi.spyOn(keyStore, "relayHost").mockImplementation(async (id) =>
    id === deviceId
      ? { identityKey: "", keys: { [generation]: { key: await key, commitment: "test" } } }
      : undefined,
  );
  vi.spyOn(enrollment, "loadRelayHostKey").mockImplementation(async (daemonId) => ({
    daemonId,
    deviceId,
    generation,
    root: await key,
  }));
  async function sealedSnapshot(snapshot: BootstrapSnapshot) {
    const root = await key;
    const owners = new Map(
      snapshot.workspaces.map((workspace) => [workspace.id, workspace.daemonId]),
    );
    const writer = (daemonId: string) => ({
      daemonId,
      generation: state.snapshotGeneration ?? generation,
      root,
    });
    const daemons = await Promise.all(
      snapshot.daemons.map(async ({ name, ...daemon }) => ({
        ...daemon,
        profile: await sealProfile(writer(daemon.id), name),
      })),
    );
    const workspaces = await Promise.all(
      snapshot.workspaces.map(async (workspace) => ({
        ...workspace,
        name: await sealName(writer(workspace.daemonId), "workspace.name", workspace.name),
      })),
    );
    const tabs = await Promise.all(
      snapshot.tabs.map(async (tab) => {
        const host = writer(required(owners.get(tab.workspaceId)));
        const entries = await Promise.all(
          Object.values(tab.panes).map(async (pane) => [
            pane.id,
            { id: pane.id, content: await sealPaneContent(host, pane.content) },
          ]),
        );
        return {
          ...tab,
          name: await sealName(host, "tab.name", tab.name),
          panes: Object.fromEntries(entries),
        };
      }),
    );
    return { ...snapshot, daemons, workspaces, tabs };
  }
  const state: StubServer = {
    snapshot: initial.snapshot ?? null,
    pendingInstalls: initial.pendingInstalls ?? [],
    closedItems: initial.closedItems ?? [],
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input.toString();
    const pathname = raw.split("?", 1)[0] ?? raw;
    const method = (init?.method ?? "GET").toUpperCase();
    if (pathname === "/api/auth/status")
      return json({
        authenticated: true,
        device: {
          id: fixtureId(2),
          name: "Test device",
          kind: "device",
          current: true,
          own: true,
          createdAt: "2026-12-01T00:00:00Z",
          lastActiveAt: "2026-12-01T00:00:00Z",
        },
      });
    if (pathname === "/api/bootstrap")
      return json(state.snapshot ? await sealedSnapshot(state.snapshot) : null);
    if (pathname === "/api/identities") return json([]);
    if (pathname === "/api/install-sessions/pending") return json(state.pendingInstalls);
    if (pathname.startsWith("/api/install-sessions/") && method === "POST") return json({});
    if (pathname === "/api/access/activity") return json({});
    if (pathname === "/api/closed-items") {
      const root = await key;
      return json(
        await Promise.all(
          state.closedItems.map(async (item) => ({
            id: item.id,
            daemonId: item.daemonId,
            kind: item.kind,
            paneCount: item.paneCount,
            closedAt: item.closedAt,
            summary: await sealValue(root, item.daemonId, generation, "closed.summary", item),
          })),
        ),
      );
    }
    if (pathname.startsWith("/api/mutations/") && method === "GET") return json(null);
    if (pathname === "/api/mutations" && method === "POST")
      return json({ status: "applied", sequence: 1, revisions: [] });
    if (pathname === "/api/versions")
      return json({
        server: { version: "0.0.0-test", commit: null },
        web: null,
        latestDaemon: null,
        latestAndroid: null,
        daemons: {},
      });
    if (pathname.startsWith("/api/agent-routes/")) return new Response(null, { status: 404 });
    if (pathname.startsWith("/api/otlp/")) return new Response(null, { status: 204 });
    return json({ message: `unhandled test route ${method} ${pathname}` }, 404);
  });
  vi.spyOn(api, "mutate");
  vi.spyOn(api, "pendingInstalls");
  vi.spyOn(api, "approveInstall");
  vi.spyOn(api, "denyInstall");
  vi.spyOn(api, "closedItems");
  return state;
}

export const agentPane = (id: string, provider = "codex"): FixturePane => ({
  id,
  content: { type: "rootAgent", provider },
});
export const terminalPane = (id: string): FixturePane => ({ id, content: { type: "terminal" } });

/** A Tab whose Panes sit side by side in the given order. */
export function fixtureTab(id: string, workspaceId: string, panes: FixturePane[], name = id): Tab {
  const [first, ...rest] = panes;
  if (!first) throw new Error("A fixture Tab needs a Pane");
  return {
    id,
    workspaceId,
    name,
    revision: 0,
    layout: rest.reduce<LayoutNode>(
      (layout, pane) => ({
        type: "split",
        axis: "horizontal",
        ratio: 5000,
        first: layout,
        second: { type: "leaf", paneId: pane.id },
      }),
      { type: "leaf", paneId: first.id },
    ),
    panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
  };
}

export function fixtureWorkspace(id: string, name: string, tabs: Tab[]): Workspace {
  return { id, daemonId: HOST_ID, name, revision: 0, tabIds: tabs.map((tab) => tab.id) };
}

export function fixtureSnapshot(
  workspaces: Workspace[],
  tabs: Tab[],
  sequence = 1,
): BootstrapSnapshot {
  return {
    sequence,
    workspaceIndex: { revision: 0, workspaceIds: workspaces.map((workspace) => workspace.id) },
    daemons: [{ id: HOST_ID, name: "Host", revision: 0, status: "online" }],
    workspaces,
    tabs,
  };
}

/** A WebSocket stand-in that answers heartbeats, so a control connection stays online. */
export class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public url: string | URL) {
    super();
    FakeSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(value: string) {
    const message = JSON.parse(value) as Record<string, unknown>;
    this.sent.push(message);
    if (message.type === "ping")
      queueMicrotask(() => this.receive({ type: "pong", nonce: message.nonce }));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  receive(value: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}

const viewport = { compact: false };
const viewportListeners = new Set<() => void>();

/** Stubs the browser APIs the shell needs under jsdom; `vi.unstubAllGlobals` undoes them. It
 * also clears storage, so no test inherits another's navigation state or outbox. */
export function stubBrowser({ compact = false } = {}) {
  window.localStorage.clear();
  window.sessionStorage.clear();
  viewport.compact = compact;
  viewportListeners.clear();
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === COMPACT_LAYOUT_QUERY && viewport.compact,
    addEventListener: (_: string, listener: () => void) => {
      if (query === COMPACT_LAYOUT_QUERY) viewportListeners.add(listener);
    },
    removeEventListener: (_: string, listener: () => void) => viewportListeners.delete(listener),
    // xterm still watches the device pixel ratio through the legacy listener API.
    addListener() {},
    removeListener() {},
  }));
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.getAnimations = vi.fn(() => []);
}

export async function setCompact(compact: boolean) {
  await act(async () => {
    viewport.compact = compact;
    for (const notify of viewportListeners) notify();
  });
  await settle();
}

export async function mountApp() {
  const container = document.createElement("div");
  document.body.append(container);
  let unmount: () => void = () => {};
  await act(async () => {
    unmount = mount(<App />, container);
  });
  await settle();
  return {
    container,
    async unmount() {
      await act(async () => unmount());
      container.remove();
    },
  };
}

export async function settle(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 150 && !check(); attempt++) await settle();
  expect(check()).toBe(true);
}

export function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

export function find<T extends Element = HTMLElement>(selector: string): T {
  return required(document.querySelector<T>(selector));
}

/** The button whose accessible name or text matches, anywhere in the document. */
export function button(label: string) {
  return required(
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) =>
        candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
    ),
  );
}

/** The first button whose text contains `text`, anywhere in the document. */
export function buttonContaining(text: string) {
  return required(
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
      candidate.textContent?.includes(text),
    ),
  );
}

export async function click(element: HTMLElement) {
  await act(async () => element.click());
  await settle();
}

/** The latest control connection; a reconnect replaces it. */
export function controlSocket() {
  return required(
    // The socket's URL also names this device's language.
    FakeSocket.instances.findLast(
      (socket) => new URL(String(socket.url)).pathname === "/ws/client",
    ),
  );
}

/** Opens the control connection and lets the Server welcome it, which puts the shell online. */
export async function connectControl(sequence = 1) {
  const control = controlSocket();
  await act(async () => {
    control.open();
    control.receive({
      type: "welcome",
      protocolMajor: PROTOCOL_MAJOR,
      sequence,
      oldestReplaySequence: 0,
      capabilities: [],
    });
  });
  await settle();
  return control;
}

/** The Tab panel the user currently sees. */
export function visibleTab() {
  return find('.retained-tab[aria-hidden="false"]');
}
