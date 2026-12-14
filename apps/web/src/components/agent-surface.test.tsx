// @vitest-environment jsdom

import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { composerDraftKey } from "@stoa/agent-core/draft-key";
import { editDraftText, flushDrafts, resetDrafts } from "@stoa/agent-core/drafts";
import { READ_DWELL_MS } from "@stoa/agent-core/pane-attention";
import { mount, signal } from "@stoa/view";
import { screen, within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { paneResources } from "../../../../packages/agent-core/src/pane-resources";
import { clearUserInput, noteUserInput } from "../access-activity";
import { createPaneCommandQueue, PaneCommandQueue } from "../agent-pane-commands";
import { AGENT_CONNECT_TIMEOUT_MS } from "../agent-relay";
import { providerFixture, wireFixture, withProviderFixture } from "../agent-test-fixtures";
import { api } from "../api";
import type {
  AgentRuntimeSnapshot,
  AgentTimelineItem,
} from "../generated/v3-agent-daemon-message.schema";
import * as telemetry from "../telemetry";
import { SurfaceActivity } from "../ui/surface";
import { AgentSurface, type AgentSurfaceProps } from "./agent-surface";

// The original reads pointer capabilities from media query lists it creates once, on import, so
// the page's pointer is installed before the imports and switched per test. A switch tells the
// lists' listeners, as a browser does when the pointer changes.
const pointer = vi.hoisted(() => {
  const FINE = "(hover: hover) and (pointer: fine)";
  let fine = false;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const list = (query: string) =>
    ({
      media: query,
      get matches() {
        return fine && query === FINE;
      },
      addEventListener(_type: string, listener: (event: { matches: boolean }) => void) {
        if (query === FINE) listeners.add(listener);
      },
      removeEventListener(_type: string, listener: (event: { matches: boolean }) => void) {
        listeners.delete(listener);
      },
    }) as unknown as MediaQueryList;
  window.matchMedia = list;
  return {
    /** The page's media query list for `query`. */
    list,
    get fine() {
      return fine;
    },
    set fine(next: boolean) {
      if (next === fine) return;
      fine = next;
      for (const listener of [...listeners]) listener({ matches: next });
    },
  };
});

vi.mock("@stoa/agent-core/attachment-bytes", async (original) => {
  const source = await original<typeof import("@stoa/agent-core/attachment-bytes")>();
  const kept = new Map<string, Blob>();
  return {
    ...source,
    readAttachment: async (id: string) => required(kept.get(id)),
    browserAttachmentBytes: {
      ...source.browserAttachmentBytes,
      async keep(input: Parameters<typeof source.browserAttachmentBytes.keep>[0]) {
        const id = crypto.randomUUID();
        const blob =
          input.source.kind === "blob"
            ? input.source.blob
            : new Blob([new Uint8Array(input.source.bytes)]);
        kept.set(id, blob);
        return {
          id,
          storageKey: id,
          storageType: "web-indexeddb",
          fileName: input.fileName,
          mimeType: input.mimeType,
          byteSize: blob.size,
          createdAt: Date.now(),
        };
      },
      sweep: async () => {},
    },
  };
});

vi.mock("../agent-direct", () => ({
  warmDirectAgent: () => () => {},
  deferDirectAgent: () => {},
  openAgentSocket: (paneId: string) => new Socket(`ws://localhost/ws/agent/${paneId}`),
}));
class Socket extends EventTarget {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  route: "shared" | "loopback" = "shared";
  sent: Record<string, unknown>[] = [];
  agent = providerFixture().agent;
  constructor(public url: string) {
    super();
    Socket.instances.push(this);
  }
  send(value: string) {
    const message = JSON.parse(value);
    this.sent.push(message);
    const request = message.action?.method === "protocol" ? message.action.args[0] : null;
    if (request?.type === "file_explorer_request") {
      // The original opener probes a path as a directory before opening it as a file.
      queueMicrotask(() =>
        providerReply(this, message, {
          messages: [
            {
              type: "file_explorer_response",
              payload: {
                requestId: request.requestId,
                cwd: request.cwd,
                path: request.path,
                mode: request.mode,
                error: "ENOTDIR: not a directory",
                directory: null,
                file: null,
              },
            },
          ],
        }),
      );
    }
    // The original opener looks a nested relative path up by suffix before opening it.
    if (request?.type === "directory_suggestions_request") {
      queueMicrotask(() =>
        providerReply(this, message, {
          messages: [
            {
              type: "directory_suggestions_response",
              payload: { requestId: request.requestId, directories: [], entries: [], error: null },
            },
          ],
        }),
      );
    }
    if (
      request?.type === "get_providers_snapshot_request" ||
      request?.type === "list_commands_request"
    ) {
      queueMicrotask(() =>
        providerReply(this, message, {
          messages: [
            request.type === "list_commands_request"
              ? {
                  type: "list_commands_response",
                  payload: {
                    agentId: request.agentId,
                    requestId: request.requestId,
                    commands: [],
                    error: null,
                  },
                }
              : {
                  type: "get_providers_snapshot_response",
                  payload: {
                    requestId: request.requestId,
                    generatedAt: new Date().toISOString(),
                    entries: [],
                  },
                },
          ],
        }),
      );
    }
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(value: unknown) {
    const message = wireFixture(value) as {
      type: string;
      snapshot?: { providerState: { agent: ReturnType<typeof providerFixture>["agent"] } };
      envelope?: {
        agent?: ReturnType<typeof providerFixture>["agent"];
        stream?: unknown;
        event: { type: string; requestId?: string };
        lifecycle: ReturnType<typeof providerFixture>["agent"]["status"];
        activeTurns?: string[];
      };
    };
    if (message.snapshot) this.agent = message.snapshot.providerState.agent;
    if (message.envelope) {
      const e = message.envelope;
      const resolved = e.event.type === "permission_resolved";
      e.agent ??= {
        ...this.agent,
        status: e.lifecycle,
        activeTurn: e.activeTurns?.[0] ? { turnId: e.activeTurns[0], startedAt: null } : null,
        pendingPermissions: resolved
          ? this.agent.pendingPermissions.filter((r) => r.id !== e.event.requestId)
          : this.agent.pendingPermissions,
      };
      e.stream ??= e.event;
      this.agent = required(e.agent);
    }
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}
function isProviderRequest(message: Record<string, unknown>, method: string) {
  return (
    message.type === "providerAction" &&
    ((message.action as { method?: string })?.method === method ||
      (method === "respond" &&
        (message.action as { method?: string; args?: Array<{ type: string }> }).method ===
          "protocol" &&
        (message.action as { args: Array<{ type: string }> }).args[0]?.type ===
          "agent_permission_response"))
  );
}
function providerReply(socket: Socket, request: Record<string, unknown>, value: unknown = null) {
  socket.receive({
    type: "providerActionResult",
    paneId: "pane",
    attachmentId: request.attachmentId,
    operationId: request.operationId,
    result: { type: "provider", value },
  });
  receiveReceipt(socket, request);
}
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing fixture value");
  return value;
}
/**
 * Runs a step and lets the promises it started settle. The Pane's views draw as soon as what they
 * read changes, so nothing else is waited for.
 */
async function act<T>(step: () => T | Promise<T>): Promise<T> {
  const result = await step();
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  return result;
}

/**
 * The Pane as the shell mounts it: drawn again for another Pane, and given its focus, Host name
 * and whether its Tab is shown as they change.
 */
const surface = {
  props: signal<AgentSurfaceProps | null>(null),
  shown: signal(true),
  unmount: () => {},
};
const root = {
  render(props: AgentSurfaceProps, options: { shown?: boolean } = {}) {
    surface.shown.set(options.shown ?? true);
    const before = surface.props.peek();
    surface.props.set(props);
    if (before?.paneId === props.paneId) return;
    surface.unmount();
    const current = () => surface.props() ?? props;
    surface.unmount = mount(
      <PaneCommandQueue.Provider value={paneCommands}>
        <SurfaceActivity.Provider value={surface.shown}>
          <AgentSurface
            {...props}
            focused={() => (current().focused as boolean | undefined) ?? true}
            hostName={() => current().hostName as string | undefined}
          />
        </SurfaceActivity.Provider>
      </PaneCommandQueue.Provider>,
      container,
    );
  },
  unmount() {
    surface.unmount();
    surface.unmount = () => {};
    surface.props.set(null);
  },
};
let container: HTMLDivElement;
const paneCommands = createPaneCommandQueue(() => true);
beforeEach(async () => {
  paneCommands.clear();
  // Each fixture reuses the same Pane ID. Reset both its in-memory draft and the pending write.
  resetDrafts();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", pointer.list);
  localStorage.clear();
  Socket.instances = [];
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  flushDrafts();
  // The Panes share one resource cache; each test starts from the Host again.
  paneResources.clear();
  container.remove();
  // Original menus and tooltips leave portal hosts; remove them while the DOM still exists.
  await act(async () => document.body.replaceChildren());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  pointer.fine = false;
});
/** Seeds the draft for the test Pane, as the original composer would. */
function seedDraft(text: string, paneId = "pane") {
  editDraftText(composerDraftKey({ serverId: `stoa:${paneId}`, agentId: paneId }), text);
}

/** The original composer's editor, as a user reaches it. */
const COMPOSER = { name: "에이전트에게 메시지..." };
function composer() {
  return within(container).getByRole<HTMLTextAreaElement>("textbox", COMPOSER);
}
/** The composer's editor if it is mounted at all, reachable or not. */
function mountedComposer() {
  return within(container).queryByRole<HTMLTextAreaElement>("textbox", {
    ...COMPOSER,
    hidden: true,
  });
}

async function ready(
  state: AgentRuntimeSnapshot["state"] = "running",
  items: AgentTimelineItem[] = [],
  props: Partial<Parameters<typeof AgentSurface>[0]> = {},
) {
  seedDraft("preserved draft");
  await act(async () => root.render({ paneId: "pane", provider: "codex", ...props }));
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    socket.receive(snapshot(state, items));
  });
  return socket;
}

function snapshot(
  state: AgentRuntimeSnapshot["state"] = "running",
  items: AgentTimelineItem[] = [],
) {
  const runtime: AgentRuntimeSnapshot = {
    streamEpoch: "epoch",
    runtimeSequence: 1,
    state,
    items,
    historyComplete: true,
    metadata: {
      provider: "codex",
      providerName: "Codex",
      capabilities: { steer: true, interrupt: true },
      config: {},
      models: [],
      permissionProfiles: [],
    },
  };
  return {
    type: "snapshot",
    paneId: "pane",
    attachmentId: "attachment",
    transferId: crypto.randomUUID(),
    chunkIndex: 0,
    chunkCount: 1,
    snapshot: withProviderFixture(runtime),
  };
}

test("distinguishes initial loading from an empty ready Agent", async () => {
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);

  // The original panel names the connection while the Pane attaches.
  expect(container.textContent).toContain("Host에 연결하는 중");
  expect(mountedComposer()).toBeNull();

  await act(async () => {
    socket.open();
    socket.receive(snapshot("idle"));
  });

  // The original reserves the composer's track space under an empty conversation instead of
  // naming it, so the ready Agent shows its empty composer.
  expect(container.textContent).not.toContain("Host에 연결하는 중");
  expect(composer().value).toBe("");
});

test("Pane chrome opens the original conversation search by command", async () => {
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    socket.receive(snapshot("completed"));
  });
  const search = { name: "패널에서 찾기" };
  await act(async () => paneCommands.request("other-pane", "search"));
  expect(within(container).queryByRole("textbox", { ...search, hidden: true })).toBeNull();
  await act(async () => {
    paneCommands.request("pane", "search");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(within(container).queryByRole("textbox", search)).not.toBeNull();
});

/** Types into the original composer as a user does: the text, then the caret after it. */
async function typeInComposer(text: string) {
  const input = composer();
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(text.length, text.length);
    document.dispatchEvent(new Event("selectionchange"));
  });
  // The composer publishes the caret after paint, then loads suggestions, and its popover
  // measures its anchor a task later.
  for (let frame = 0; frame < 5; frame += 1)
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
}

test("the original Composer lists slash commands in a popover inside its Pane", async () => {
  const socket = await ready("idle");
  await typeInComposer("/");
  expect(
    socket.sent.some(
      (message) =>
        isProviderRequest(message, "protocol") &&
        (message.action as { args: Array<{ type: string }> }).args[0]?.type ===
          "list_commands_request",
    ),
  ).toBe(true);
  // Without provider commands the original lists its own actions only once a search names them.
  await typeInComposer("/cl");
  expect(suggestion("/clear")).not.toBeNull();
  await typeInComposer("/ex");
  expect(suggestion("/exit")).not.toBeNull();
});

/** The original Composer's suggestion named `label` in the popover inside the Pane. Its rows are
 * labelled "name, description" but carry no option role, so they are found by that label. */
function suggestion(label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return within(container).getByLabelText(new RegExp(`^${escaped}(, |$)`));
}

/** Picks a suggestion from the original Composer's open popover. */
async function pickSuggestion(label: string) {
  const option = suggestion(label);
  await act(async () => option.click());
  for (let frame = 0; frame < 3; frame += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}

function archiveRequests(socket: Socket) {
  return socket.sent.filter(
    (message) =>
      isProviderRequest(message, "protocol") &&
      (message.action as { args: Array<{ type: string }> }).args[0]?.type ===
        "archive_agent_request",
  );
}

test("/exit closes the agent's Pane instead of archiving it on the Host", async () => {
  const onClose = vi.fn(async () => {});
  const socket = await ready("idle", [], { onClose });
  await typeInComposer("/exit");
  await pickSuggestion("/exit");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(archiveRequests(socket)).toEqual([]);
});

test("/clear puts a draft with the agent's provider and settings in its Pane's place", async () => {
  const onClose = vi.fn(async () => {});
  const onReplaceWithDraft = vi.fn(async () => {});
  const socket = await ready("idle", [], { onClose, onReplaceWithDraft });
  await typeInComposer("/clear");
  await pickSuggestion("/clear");
  expect(onReplaceWithDraft).toHaveBeenCalledTimes(1);
  expect(onReplaceWithDraft).toHaveBeenCalledWith(
    {
      kind: "draft",
      draftId: expect.any(String),
      newAgent: true,
      setup: expect.objectContaining({ provider: "codex", cwd: "/tmp" }),
      attachments: [],
    },
    "/tmp",
  );
  // The replacement ends the session; nothing else closes or archives it.
  expect(onClose).not.toHaveBeenCalled();
  expect(archiveRequests(socket)).toEqual([]);
});

/** An idle agent with one answered turn, on a Host that reports `features`. */
async function answeredTurn(features: Record<string, boolean>) {
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  const message = snapshot("idle", [
    { id: "question", turnId: "turn", kind: "userMessage", status: "completed", text: "Question" },
    { id: "answer", turnId: "turn", kind: "finalAnswer", status: "completed", text: "Answer" },
  ]);
  Object.assign(message.snapshot.providerState, { workspaceFeatures: features });
  await act(async () => {
    socket.open();
    socket.receive(message);
  });
  return socket;
}

/** Chooses `item` in the original Fork menu of the answered turn. */
async function forkFromMenu(
  item: "이 지점에서 새 패널로 분기" | "이 지점에서 새 워크스페이스로 분기",
) {
  await act(async () =>
    within(container).getByRole("button", { name: "이 대화에서 분기" }).click(),
  );
  await act(async () => screen.getByRole("menuitem", { name: item }).click());
}

/** Lets the Fork menu finish closing, so its portal is gone before the test ends. */
async function forkMenuClosed() {
  for (let frame = 0; frame < 10; frame += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  // The original menu surface has no menu role; its items are what it draws.
  expect(screen.queryAllByRole("menuitem", { hidden: true })).toEqual([]);
}

test("the Fork menu continues the agent in a native fork beside it", async () => {
  const focused: string[] = [];
  const focus = (event: Event) => focused.push((event as CustomEvent).detail.paneId);
  window.addEventListener("stoa-focus-pane", focus);
  try {
    const socket = await answeredTurn({ nativeSessionFork: true });
    await forkFromMenu("이 지점에서 새 패널로 분기");
    const fork = required(socket.sent.find((message) => message.type === "forkAgent"));
    expect(fork).toMatchObject({ boundary: { boundaryMessageId: "answer" }, placement: "beside" });
    await act(async () => {
      socket.receive({
        type: "forkCreated",
        paneId: "pane",
        attachmentId: fork.attachmentId,
        operationId: fork.operationId,
        forkPaneId: "fork",
      });
      receiveReceipt(socket, fork);
    });
    await forkMenuClosed();
    expect(focused).toEqual(["fork"]);
  } finally {
    window.removeEventListener("stoa-focus-pane", focus);
  }
});

test("an agent whose Host cannot fork its session offers no Fork", async () => {
  await answeredTurn({});
  expect(within(container).queryByRole("button", { name: "이 대화에서 분기" })).toBeNull();
});

test("a tail-only Fork Host offers Fork only on the last turn and sends no boundary", async () => {
  await act(async () => root.render({ paneId: "pane", provider: "antigravity" }));
  const socket = required(Socket.instances[0]);
  const message = snapshot("idle", [
    { id: "q1", turnId: "t1", kind: "userMessage", status: "completed", text: "First" },
    { id: "a1", turnId: "t1", kind: "finalAnswer", status: "completed", text: "Answer 1" },
    { id: "q2", turnId: "t2", kind: "userMessage", status: "completed", text: "Second" },
    { id: "a2", turnId: "t2", kind: "finalAnswer", status: "completed", text: "Answer 2" },
  ]);
  Object.assign(message.snapshot.providerState, {
    workspaceFeatures: { nativeSessionFork: true, nativeSessionForkTailOnly: true },
  });
  await act(async () => {
    socket.open();
    socket.receive(message);
  });
  const forkButtons = within(container).getAllByRole("button", { name: "이 대화에서 분기" });
  expect(forkButtons).toHaveLength(1);
  await forkFromMenu("이 지점에서 새 패널로 분기");
  const fork = required(socket.sent.find((sent) => sent.type === "forkAgent"));
  expect(fork).toMatchObject({ boundary: {}, placement: "beside" });
  await act(async () => {
    receiveReceipt(socket, fork);
  });
  await forkMenuClosed();

  // A live Host event updating workspaceFeatures switches the Pane to per-turn Fork immediately.
  await act(async () => {
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: message.snapshot.streamEpoch,
      runtimeSequence: message.snapshot.runtimeSequence + 1,
      envelope: {
        paneId: "pane",
        sequence: message.snapshot.providerState.sequence + 1,
        epoch: message.snapshot.providerState.timeline.epoch,
        event: { type: "state", lifecycle: "idle" },
        lifecycle: "idle",
        activeTurns: [],
        workspaceFeatures: { nativeSessionFork: true },
      },
    });
  });
  expect(within(container).getAllByRole("button", { name: "이 대화에서 분기" })).toHaveLength(2);
});

test("an agent whose Pane fails to close keeps its conversation and Composer", async () => {
  const onClose = vi.fn(async () => {
    throw new Error("Host 연결이 필요합니다.");
  });
  await ready("idle", [], { onClose });
  await typeInComposer("/exit");
  await pickSuggestion("/exit");
  expect(onClose).toHaveBeenCalledTimes(1);
  // An archived agent would show its callout in place of the Composer.
  expect(within(container).queryByRole("textbox", COMPOSER)).not.toBeNull();
});

test("a read-only conversation shows neither its composer nor its prompts", async () => {
  const question: AgentTimelineItem = {
    id: "approval:42",
    turnId: "turn",
    kind: "question",
    status: "pending",
    questions: [
      {
        id: "choice",
        header: "Choice",
        question: "Which option?",
        options: [{ label: "Selected", description: "Use this option" }],
      },
    ],
  };
  await ready("running", [question], { readOnly: true });
  expect(mountedComposer()).toBeNull();
  expect(container.textContent).not.toContain("Which option?");
});

test("answered questions cannot be submitted twice and native resolution removes their card", async () => {
  const question: AgentTimelineItem = {
    id: "approval:42",
    turnId: "turn",
    kind: "question",
    status: "pending",
    questions: [
      {
        id: "choice",
        header: "Choice",
        question: "Which option?",
        options: [{ label: "Selected", description: "Use this option" }],
      },
    ],
  };
  const socket = await ready("running", [
    question,
    { id: "approval:43", turnId: "turn", kind: "approval", status: "pending" },
  ]);
  const pane = within(container);
  await act(async () => pane.getByRole("radio", { name: "Selected" }).click());
  const submit = pane.getByRole("button", { name: "제출" });
  await act(async () => submit.click());
  const request = required(socket.sent.find((message) => isProviderRequest(message, "respond")));
  expect(request.action).toEqual({
    type: "provider",
    method: "protocol",
    args: [
      {
        type: "agent_permission_response",
        agentId: "pane",
        requestId: question.id,
        response: {
          behavior: "allow",
          updatedInput: {
            questions: [
              {
                id: "choice",
                header: "Choice",
                question: "Which option?",
                options: [{ label: "Selected", description: "Use this option" }],
              },
            ],
            answers: { Choice: "Selected" },
          },
        },
      },
    ],
  });
  await act(async () => submit.click());
  expect(socket.sent.filter((message) => isProviderRequest(message, "respond"))).toHaveLength(1);
  await act(async () => {
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      envelope: {
        paneId: "pane",
        epoch: "epoch",
        sequence: 2,
        lifecycle: "running",
        activeTurns: ["turn"],
        event: { type: "permission_resolved", provider: "codex", requestId: question.id },
      },
    });
    socket.receive({
      type: "providerActionResult",
      paneId: "pane",
      attachmentId: "attachment",
      operationId: request.operationId,
      result: {
        type: "provider",
        value: {
          messages: [
            {
              type: "agent_permission_resolved",
              payload: {
                agentId: "pane",
                requestId: question.id,
                resolution: { behavior: "allow" },
              },
            },
          ],
        },
      },
    });
    receiveReceipt(socket, request);
  });
  expect(container.textContent).not.toContain("Which option?");
  expect(container.textContent).toContain("수락");
  expect(composer().value).toBe("preserved draft");
});

test("an answer the Host rejects keeps its questions and says so in an alert on the card", async () => {
  const question: AgentTimelineItem = {
    id: "approval:44",
    turnId: "turn",
    kind: "question",
    status: "pending",
    questions: [
      {
        id: "choice",
        header: "Choice",
        question: "Which option?",
        options: [{ label: "Selected", description: "Use this option" }],
      },
    ],
  };
  const socket = await ready("running", [question]);
  const pane = within(container);
  const failed = "응답을 보내지 못했습니다. 다시 선택해 주세요.";
  const cardAlert = () =>
    pane.queryAllByRole("alert").find((alert) => alert.textContent?.includes(failed));
  await act(async () => pane.getByRole("radio", { name: "Selected" }).click());
  await act(async () => pane.getByRole("button", { name: "제출" }).click());
  expect(cardAlert()).toBeUndefined();
  const request = required(socket.sent.find((message) => isProviderRequest(message, "respond")));
  await act(async () => receiveReceipt(socket, request, false, "question expired"));
  await vi.waitFor(() => expect(cardAlert()?.textContent).toBe(failed));
  expect(container.textContent).toContain("Which option?");
});

test("shows a persisted Claude usage-limit reason without disabling resume input", async () => {
  const socket = await ready("completed");
  await act(async () =>
    socket.receive({
      type: "runtimeMetadataUpdated",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      metadata: {
        provider: "claude",
        providerName: "Claude Code",
        capabilities: {},
        config: {},
        models: [],
        permissionProfiles: [],
        blockedReason: "You've hit your session limit · resets 8:40pm (Asia/Seoul)",
      },
    }),
  );
  expect(within(container).getByRole("status").textContent).toContain("resets 8:40pm");
  expect(composer().disabled).toBe(false);
});

test("keeps one Agent attachment without periodic full-snapshot audits", async () => {
  vi.useFakeTimers();
  const socket = await ready();
  expect(socket.sent.filter((message) => message.type === "attach")).toHaveLength(1);

  await act(async () => vi.advanceTimersByTime(60_000));

  expect(socket.sent.filter((message) => message.type === "attach")).toHaveLength(1);
  vi.useRealTimers();
});

test("waits for the first snapshot when live events arrive during Agent attachment", async () => {
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    socket.receive({
      type: "turnState",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 41,
      state: "running",
    });
  });
  expect(socket.readyState).toBe(1);
  // The original panel keeps loading until the authoritative snapshot arrives.
  expect(within(container).queryByRole("progressbar")).not.toBeNull();

  const initial = snapshot("running", [
    {
      id: "answer",
      turnId: "turn",
      kind: "finalAnswer",
      status: "completed",
      text: "Snapshot is ready",
    },
  ]);
  initial.snapshot.runtimeSequence = 42;
  await act(async () => socket.receive(initial));
  expect(container.textContent).toContain("Snapshot is ready");
  await act(async () => {
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 43,
      envelope: {
        paneId: "pane",
        epoch: "epoch",
        sequence: 43,
        lifecycle: "running",
        activeTurns: ["turn"],
        row: { seq: 2, timestamp: new Date().toISOString() },
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", messageId: "answer-live", text: "Live update" },
          turnId: "turn",
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  expect(container.textContent).toContain("Live update");
  expect(socket.sent.filter((message) => message.type === "attach")).toHaveLength(1);
  expect(socket.readyState).toBe(1);

  // A real gap after the baseline is established must still force recovery.
  await act(async () =>
    socket.receive({
      type: "turnState",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 45,
      state: "completed",
    }),
  );
  expect(socket.readyState).toBe(3);
});

test.each(["epoch", "new-epoch"])(
  "waits for a new snapshot before validating live events after reconnect (%s)",
  async (epoch) => {
    vi.useFakeTimers();
    const first = await ready("running", [
      {
        id: "answer",
        turnId: "turn",
        kind: "finalAnswer",
        status: "completed",
        text: "Existing content",
      },
    ]);
    await act(async () => {
      first.close();
      vi.advanceTimersByTime(1000);
    });
    const second = required(Socket.instances[1]);
    await act(async () => {
      second.open();
      second.receive({
        type: "turnState",
        paneId: "pane",
        streamEpoch: epoch,
        runtimeSequence: 10,
        state: "running",
      });
    });
    expect(second.readyState).toBe(1);
    expect(container.textContent).toContain("Existing content");
    const restored = snapshot("completed", [
      {
        id: "answer",
        turnId: "turn",
        kind: "finalAnswer",
        status: "completed",
        text: "Restored content",
      },
    ]);
    restored.snapshot.streamEpoch = epoch;
    restored.snapshot.runtimeSequence = 11;
    await act(async () => {
      second.receive(restored);
      vi.advanceTimersByTime(20_000);
    });
    expect(container.textContent).toContain("Restored content");
    expect(second.readyState).toBe(1);
    expect(Socket.instances).toHaveLength(2);
    vi.useRealTimers();
  },
);

test("reconnects when an open Agent socket receives no authoritative response", async () => {
  vi.useFakeTimers();
  await act(async () => root.render({ paneId: "pane", provider: "claude" }));
  const first = required(Socket.instances[0]);
  await act(async () => first.open());
  expect(first.sent.filter((message) => message.type === "attach")).toHaveLength(1);

  await act(async () => vi.advanceTimersByTime(AGENT_CONNECT_TIMEOUT_MS - 1));
  expect(first.readyState).toBe(1);
  await act(async () => vi.advanceTimersByTime(1));
  expect(first.readyState).toBe(3);
  await act(async () => vi.advanceTimersByTime(1000));
  expect(Socket.instances).toHaveLength(2);
  vi.useRealTimers();
});

test("keeps an authoritative unavailable Agent response connected", async () => {
  vi.useFakeTimers();
  await act(async () => root.render({ paneId: "pane", provider: "claude" }));
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    vi.advanceTimersByTime(AGENT_CONNECT_TIMEOUT_MS - 1_000);
    socket.receive({
      type: "error",
      paneId: "pane",
      attachmentId: null,
      code: "agent_resume_failed",
      message: "이 Host에서 이 패널의 에이전트를 찾지 못했습니다.",
    });
    vi.advanceTimersByTime(60_000);
  });

  expect(socket.readyState).toBe(1);
  expect(Socket.instances).toHaveLength(1);
  expect(container.textContent).toContain("이 Host에서 이 패널의 에이전트를 찾지 못했습니다.");
  expect(container.querySelector('[data-agent-unavailable="unavailable"]')).not.toBeNull();
  vi.useRealTimers();
});

test("shows a session coming back as progress, and its reason only once", async () => {
  vi.useFakeTimers();
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    socket.receive({
      type: "error",
      paneId: "pane",
      attachmentId: null,
      code: "agent_recovering",
      message: "에이전트 세션에 다시 연결하는 중입니다. 잠시 후 다시 시도하세요.",
    });
    socket.receive({
      type: "runtimeMetadataUpdated",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 3,
      metadata: {
        provider: "codex",
        blockedReason: "Agent 실행이 중단되어 대화를 다시 연결하는 중입니다.",
      },
    });
  });
  expect(container.querySelector('[data-agent-unavailable="recovering"]')).not.toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector(".agent-provider-blocked")).toBeNull();
  const reason = "복구 중 문제가 반복되었습니다. 대화를 다시 연결하는 중입니다.";
  expect(container.textContent).not.toContain(reason);
  // A Host speaking English names its sentence, which this Korean page says in Korean.
  await act(async () => {
    socket.receive({
      type: "runtimeMetadataUpdated",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 4,
      metadata: {
        provider: "codex",
        blockedReason: "Recovery keeps running into a problem. Reconnecting the conversation.",
        blockedReasonText: { kind: "daemonAgents.recovery.retrying" },
      },
    });
  });
  expect(container.querySelector('[data-agent-unavailable="recovering"]')?.textContent).toContain(
    reason,
  );
  expect(container.textContent?.split(reason)).toHaveLength(2);
  vi.useRealTimers();
});

test("shows a clear Agent Host replacement state instead of an offline spinner and recovers on snapshot", async () => {
  vi.useFakeTimers();
  await act(async () =>
    root.render({ paneId: "pane", provider: "codex", hostName: "Desktop Windows" }),
  );
  const socket = required(Socket.instances[0]);
  await act(async () => {
    socket.open();
    socket.receive({
      type: "error",
      paneId: "pane",
      attachmentId: null,
      code: "agent_host_update_required",
      message:
        "Agent Host 업데이트가 필요합니다. 작업을 마친 뒤 Agent Host를 교체하면 저장된 대화에서 다시 시작할 수 있습니다.",
    });
  });

  const view = container.querySelector('[data-agent-unavailable="host-update-required"]');
  expect(view).not.toBeNull();
  expect(view?.textContent).toContain("이 대화를 실행하는 프로세스를 교체해야 합니다");
  expect(view?.textContent).toContain("stoa daemon restart --agent-hosts");
  expect(container.textContent).not.toContain(
    "호스트가 온라인 상태가 되면 이 에이전트를 표시합니다.",
  );
  // Once the Host replaces the session and reports idle, the Pane reattaches and renders.
  await act(async () => {
    socket.receive({
      type: "statusSnapshot",
      paneId: "pane",
      streamEpoch: "recovered",
      runtimeSequence: 1,
      state: "idle",
      backgroundTasks: [],
    });
    vi.advanceTimersByTime(0);
  });
  const second = required(Socket.instances[1]);
  await act(async () => {
    second.open();
    second.receive(
      snapshot("idle", [
        {
          id: "recovered-msg",
          turnId: "turn",
          kind: "finalAnswer",
          status: "completed",
          text: "Recovered after Agent Host restart",
        },
      ]),
    );
  });
  expect(container.querySelector("[data-agent-unavailable]")).toBeNull();
  expect(container.textContent).toContain("Recovered after Agent Host restart");
  vi.useRealTimers();
});

test("uses snapshot chunk progress instead of total transfer time", async () => {
  vi.useFakeTimers();
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  const transferId = crypto.randomUUID();
  const fullProvider = withProviderFixture(
    snapshot(
      "running",
      [0, 1].map((index) => ({
        id: `item-${index}`,
        turnId: "turn",
        kind: "userMessage",
        status: "completed",
        text: `Chunk ${index}`,
      })),
    ).snapshot,
  ).providerState;
  const chunk = (chunkIndex: number) => ({
    type: "snapshot",
    paneId: "pane",
    attachmentId: "attachment",
    transferId,
    chunkIndex,
    chunkCount: 2,
    snapshot: {
      providerState: fullProvider,
      streamEpoch: "epoch",
      runtimeSequence: 1,
      state: "running",
      items: [
        {
          id: `item-${chunkIndex}`,
          turnId: "turn",
          kind: "userMessage",
          status: "completed",
          text: `Chunk ${chunkIndex}`,
        },
      ],
      metadata: {
        provider: "codex",
        providerName: "Codex",
        capabilities: {},
        config: {},
        models: [],
        permissionProfiles: [],
      },
    },
  });
  await act(async () => {
    socket.open();
    vi.advanceTimersByTime(AGENT_CONNECT_TIMEOUT_MS - 1_000);
    socket.receive(chunk(0));
    vi.advanceTimersByTime(9_000);
    socket.receive(chunk(1));
    vi.advanceTimersByTime(60_000);
  });

  expect(socket.readyState).toBe(1);
  expect(Socket.instances).toHaveLength(1);
  expect(container.textContent).toContain("Chunk 0");
  expect(container.textContent).toContain("Chunk 1");
  vi.useRealTimers();
});

test("the Host send clears the editor immediately and accepts the native result", async () => {
  const socket = await ready();
  const request = await sendDraft(socket);
  expect((request.action as { args: unknown[] }).args[0]).toMatchObject({
    text: "preserved draft",
  });
  expect(composer().value).toBe("");
  await act(async () => providerReply(socket, request));
  expect(composer().value).toBe("");
});

/** Lets a mouse-like pointer drive the page, as on the desktop; tests start on a touch screen. */
function useFinePointer() {
  pointer.fine = true;
}

/** Presses Enter in the composer; on-screen keyboards report no physical `code`. */
async function pressEnter(code: string) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    composer().dispatchEvent(event);
  });
  return event;
}

test("a touch screen's on-screen Enter adds a line while a hardware Enter still sends", async () => {
  const socket = await ready();
  expect((await pressEnter("")).defaultPrevented).toBe(false);
  expect(socket.sent.some((message) => isProviderRequest(message, "send"))).toBe(false);
  expect((await pressEnter("Enter")).defaultPrevented).toBe(true);
  expect(socket.sent.some((message) => isProviderRequest(message, "send"))).toBe(true);
});

test("only a mouse-driven desktop advertises the composer's focus shortcut", async () => {
  // The original shows the hint in a focused Pane whose empty composer does not hold focus.
  const emptyFocusedComposer = async (takesFocus: boolean) => {
    const paneId = takesFocus ? "mouse-composer" : "touch-composer";
    seedDraft("", paneId);
    await act(async () => root.render({ paneId, provider: "codex", focused: true }));
    const socket = required(Socket.instances[0]);
    await act(async () => {
      socket.open();
      socket.receive({ ...snapshot("idle"), paneId });
    });
    const textbox = within(container).getByRole<HTMLTextAreaElement>("textbox", COMPOSER);
    expect(textbox.value).toBe("");
    // With a mouse the composer takes focus a frame later; a blur before that would not last.
    if (takesFocus) await vi.waitFor(() => expect(document.activeElement).toBe(textbox));
    await act(async () => textbox.blur());
    return container.textContent ?? "";
  };
  // A phone or tablet has no keys for the chord, so it shows no hint.
  expect(await emptyFocusedComposer(false)).not.toContain("로 입력란에 포커스");
  await act(async () => root.unmount());
  useFinePointer();
  Socket.instances = [];
  expect(await emptyFocusedComposer(true)).toContain("로 입력란에 포커스");
});

test("a mouse-driven desktop sends with every Enter as before", async () => {
  useFinePointer();
  const socket = await ready();
  await pressEnter("");
  expect(socket.sent.some((message) => isProviderRequest(message, "send"))).toBe(true);
});

test("a touch screen keeps a sent message's actions visible instead of waiting for hover", async () => {
  const items: AgentTimelineItem[] = [
    { id: "question", turnId: "turn", kind: "userMessage", status: "completed", text: "Question" },
  ];
  await ready("idle", items);
  // The original hides the row by opacity and stops it from taking a tap until it is hovered.
  // The row itself has no role or name, so its copy action shows whether a tap reaches it.
  const copy = () => within(container).getByRole("button", { name: "메시지 복사" });
  expect(getComputedStyle(copy()).pointerEvents).toBe("auto");
  await act(async () => root.unmount());
  useFinePointer();
  Socket.instances = [];
  await ready("idle", items);
  expect(getComputedStyle(copy()).pointerEvents).toBe("none");
});

/** Whether the composer button named `name`, mounted either way, is out of the accessibility
 * tree. */
function hiddenControl(name: string | RegExp) {
  within(container).getByRole("button", { name, hidden: true });
  return within(container).queryByRole("button", { name }) === null;
}

/** Marks an on-screen keyboard open or closed, as `virtual-keyboard.ts` does. */
async function onScreenKeyboard(open: boolean) {
  await act(async () => {
    if (open) document.documentElement.dataset.keyboard = "open";
    else delete document.documentElement.dataset.keyboard;
  });
}

const attachButton = () => within(container).getByRole("button", { name: "첨부 추가" });
/** The attachment menu by an item it always offers; the original surface has no menu role. */
const attachmentMenu = () => screen.queryByRole("menuitem", { name: "파일 업로드", hidden: true });

test("an open on-screen keyboard leaves the composer its field, attachment and primary action", async () => {
  const socket = await ready("idle");
  // The toolbar folds under the field rather than unmounting, so its other controls leave the
  // accessibility tree while the attachment button and the primary action stay reachable.
  const model = /^모델 선택/;
  expect(hiddenControl(model)).toBe(false);
  const editor = composer();
  await act(async () => editor.focus());
  try {
    await onScreenKeyboard(true);
    expect(hiddenControl(model)).toBe(true);
    expect(hiddenControl("첨부 추가")).toBe(false);
    expect(
      within(container).getAllByRole("button", { name: "메시지 보내기", hidden: true }),
    ).toHaveLength(1);
    // The editor keeps its element and focus, so the keyboard that condensed it stays open.
    expect(composer()).toBe(editor);
    expect(document.activeElement).toBe(editor);
    const request = await sendDraft(socket);
    expect((request.action as { args: unknown[] }).args[0]).toMatchObject({
      text: "preserved draft",
    });
  } finally {
    await onScreenKeyboard(false);
  }
  expect(hiddenControl(model)).toBe(false);
});

test("the condensed composer's attachment menu opens once the keyboard has closed", async () => {
  await ready("idle");
  const editor = composer();
  await act(async () => editor.focus());
  try {
    await onScreenKeyboard(true);
    await act(async () => attachButton().click());
    // The press lets the keyboard go; a menu placed now would stay where the keyboard had pushed
    // the composer once the window grows back.
    expect(document.activeElement).not.toBe(editor);
    expect(attachmentMenu()).toBeNull();
  } finally {
    await onScreenKeyboard(false);
  }
  expect(attachmentMenu()).not.toBeNull();
});

test("going back to the field drops an attachment menu still waiting for the keyboard", async () => {
  await ready("idle");
  const editor = composer();
  await act(async () => editor.focus());
  try {
    await onScreenKeyboard(true);
    await act(async () => attachButton().click());
    await act(async () => editor.focus());
  } finally {
    await onScreenKeyboard(false);
  }
  expect(attachmentMenu()).toBeNull();
});

test("an attachment menu opens even when the keyboard never reports closing", async () => {
  await ready("idle");
  vi.useFakeTimers();
  const editor = composer();
  await act(async () => editor.focus());
  try {
    await onScreenKeyboard(true);
    await act(async () => attachButton().click());
    expect(attachmentMenu()).toBeNull();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(attachmentMenu()).not.toBeNull();
  } finally {
    await onScreenKeyboard(false);
  }
});

test("an uncertain native send is never replayed automatically after remount", async () => {
  const first = await ready();
  await sendDraft(first);
  await act(async () => root.unmount());
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const second = required(Socket.instances.at(-1));
  await act(async () => {
    second.open();
    second.receive(snapshot("running"));
  });
  expect(second.sent.some((message) => isProviderRequest(message, "send"))).toBe(false);
});

test("runtime events this client does not read still advance the stream position", async () => {
  const socket = await ready("idle");
  await act(async () => {
    // An event type introduced by a newer Daemon (or removed from this client).
    socket.receive({
      type: "laterDaemonEvent",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
    });
    socket.receive({
      type: "turnState",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 3,
      state: "running",
    });
  });
  expect(socket.readyState).toBe(1);
  expect(Socket.instances).toHaveLength(1);
});

test("a rejected native send preserves the draft and permits an explicit retry", async () => {
  const socket = await ready("idle");
  const first = await sendDraft(socket);
  await act(async () => receiveReceipt(socket, first, false, "provider unavailable"));
  expect(composer().value).toBe("preserved draft");
  expect(container.textContent).toContain("provider unavailable");
  const retry = await sendDraft(socket);
  expect(retry.operationId).not.toBe(first.operationId);
  await act(async () => providerReply(socket, retry));
  expect(composer().value).toBe("");
});

test("renders Korean emphasis and ranges through the embedded the Host renderer", async () => {
  await ready("completed", [
    {
      id: "korean-answer",
      turnId: "turn",
      kind: "finalAnswer",
      status: "completed",
      text: "**설정(필수)**을 확인. **약 10~20%**를\n\n100~200 또는 200~300\n\n100 ~ 200 또는 200 ~ 300\n\n~삭제~와 ~~제거~~\n\n| A | B |\n| --- | --- |\n| **굵게** | 100~200 |",
    },
  ]);
  await vi.waitFor(() =>
    expect(
      within(container)
        .getAllByRole("strong")
        .map((e) => e.textContent),
    ).toEqual(expect.arrayContaining(["설정(필수)", "약 10~20%", "굵게"])),
  );
  // Strikethrough stays a tag lookup: the ARIA map Testing Library reads gives `del` its
  // `deletion` role but `s`, which the original renderer draws, none.
  expect([...container.querySelectorAll("del,s")].map((e) => e.textContent)).toEqual([
    "삭제",
    "제거",
  ]);
  expect(container.textContent).toContain("100 ~ 200 또는 200 ~ 300");
  expect(within(container).getByRole("table").textContent).toContain("100~200");
});

test.each([
  { destination: "/tmp/test.md:12", path: "test.md", lineStart: 12 },
  { destination: "</tmp/My Report.md>", path: "My Report.md" },
  { destination: "/tmp/My%20Report.md", path: "My Report.md" },
  { destination: "<docs/한글 보고서.md#L5>", path: "docs/한글 보고서.md", lineStart: 5 },
  { destination: "<C:/Users/Test User/report.md>", path: "C:/Users/Test User/report.md" },
  { destination: "<file:///tmp/My Report.md>", path: "My Report.md" },
  { destination: "<~/My Notes/report.md>", path: "~/My Notes/report.md" },
  { destination: "</tmp/My%2520 Report.md>", path: "My%20 Report.md" },
])(
  "opens the rendered file link $destination in a Stoa Pane",
  async ({ destination, path, lineStart }) => {
    const open = vi.fn().mockResolvedValue(undefined);
    await act(async () =>
      root.render({ paneId: "pane", provider: "codex", onOpenWorkScreen: open }),
    );
    const socket = required(Socket.instances[0]);
    const initial = snapshot("completed", [
      {
        id: "answer",
        turnId: "turn",
        kind: "finalAnswer",
        status: "completed",
        text: `[파일](${destination})`,
      },
    ]);
    required(initial.snapshot.metadata).cwd = "/tmp";
    await act(async () => {
      socket.open();
      socket.receive(initial);
    });
    // The original markdown renderer parses asynchronously before it draws links.
    const href = destination.startsWith("<") ? destination.slice(1, -1) : destination;
    const link = await vi.waitFor(() => {
      const named = within(container).getByRole("link", { name: "파일" });
      expect(named.getAttribute("href")).toBe(href);
      return named;
    });
    await act(async () => link.click());
    expect(open).toHaveBeenCalledWith(
      { kind: "file", path, lineStart, lineEnd: undefined },
      "/tmp",
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(socket.sent.some((message) => message.type === "hostFile")).toBe(false);
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
  },
);

test.each([
  {
    destination: "~/projects/handoff/",
    target: { kind: "files" },
    cwd: "~/projects/handoff",
  },
  {
    destination: "/var/notes/",
    target: { kind: "files" },
    cwd: "/var/notes",
  },
  {
    destination: "/tmp/docs/",
    target: { kind: "files", path: "docs" },
    cwd: "/tmp",
  },
])(
  "opens the rendered folder link $destination in the Stoa explorer",
  async ({ destination, target, cwd }) => {
    const open = vi.fn().mockResolvedValue(undefined);
    await act(async () =>
      root.render({ paneId: "pane", provider: "codex", onOpenWorkScreen: open }),
    );
    const socket = required(Socket.instances[0]);
    const initial = snapshot("completed", [
      {
        id: "answer",
        turnId: "turn",
        kind: "finalAnswer",
        status: "completed",
        text: `[폴더](${destination})`,
      },
    ]);
    required(initial.snapshot.metadata).cwd = "/tmp";
    await act(async () => {
      socket.open();
      socket.receive(initial);
    });
    const link = await vi.waitFor(() => within(container).getByRole("link", { name: "폴더" }));
    await act(async () => link.click());
    expect(open).toHaveBeenCalledWith(target, cwd);
    expect(open).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("작업 공간 밖의 경로입니다");
  },
);

test("records one correlated attach timing per connection, including recovery", async () => {
  vi.useFakeTimers();
  const recorded = vi.spyOn(telemetry, "recordTelemetry");
  try {
    const first = await ready("idle");
    await act(async () => first.receive(snapshot("idle")));
    const firstAttach = required(first.sent.find((message) => message.type === "attach"));
    let spans = recorded.mock.calls.filter(([name]) => name === "agent.attach");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.[1]?.tags?.trace).toBe(firstAttach.attachmentId);
    expect(spans[0]?.[1]?.durationMs).toBeGreaterThanOrEqual(0);
    await act(async () => {
      first.close();
      vi.advanceTimersByTime(1000);
    });
    const second = required(Socket.instances.at(-1));
    await act(async () => {
      second.open();
      second.receive(snapshot("idle"));
    });
    const secondAttach = required(second.sent.find((message) => message.type === "attach"));
    spans = recorded.mock.calls.filter(([name]) => name === "agent.attach");
    expect(spans).toHaveLength(2);
    expect(spans[1]?.[1]?.tags?.trace).toBe(secondAttach.attachmentId);
    expect(secondAttach.attachmentId).not.toBe(firstAttach.attachmentId);
  } finally {
    recorded.mockRestore();
    vi.useRealTimers();
  }
});

async function clickSendDraft() {
  await act(async () =>
    within(container)
      // The original composer's primary action: plain send, or steer while a turn runs.
      .getByRole("button", { name: /^(메시지 보내기|보내고 지시 추가)$/ })
      .click(),
  );
}
async function sendDraft(socket: Socket) {
  await clickSendDraft();
  return required(socket.sent.filter((message) => isProviderRequest(message, "send")).at(-1));
}

test("the Host timeline activity prevents false stalls while metadata cannot hide a quiet turn", async () => {
  vi.useFakeTimers();
  const recorded = vi.spyOn(telemetry, "recordTelemetry");
  try {
    const socket = await ready("running");
    let sequence = 1;
    const receive = (event: Record<string, unknown>) =>
      socket.receive({
        type: "provider",
        paneId: "pane",
        streamEpoch: "epoch",
        runtimeSequence: ++sequence,
        envelope: {
          paneId: "pane",
          epoch: "epoch",
          sequence,
          lifecycle: "running",
          activeTurns: ["turn"],
          event,
        },
      });
    const timeline = {
      type: "timeline",
      provider: "codex",
      turnId: "turn",
      item: {
        type: "assistant_message",
        messageId: "answer-live",
        text: "private streamed answer",
      },
    };
    await act(async () => receive(timeline));
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        vi.advanceTimersByTime(6000);
        receive(timeline);
      });
    }
    expect(recorded.mock.calls.filter(([name]) => name === "agent.stall")).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(6000);
      receive({ type: "state", lifecycle: "running" });
      vi.advanceTimersByTime(6000);
      receive(timeline);
    });
    const stalls = recorded.mock.calls.filter(([name]) => name === "agent.stall");
    expect(stalls).toHaveLength(1);
    expect(stalls[0]?.[1]).toMatchObject({ durationMs: 12000, tags: { reason: "resumed" } });
    expect(JSON.stringify(stalls)).not.toContain("private");
    await act(async () => {
      vi.advanceTimersByTime(12000);
      receive({ type: "turn_completed", provider: "codex", turnId: "turn" });
    });
    expect(
      recorded.mock.calls.filter(([name]) => name === "agent.stall").at(-1)?.[1]?.tags?.reason,
    ).toBe("ended");
  } finally {
    recorded.mockRestore();
  }
});

test("an agent's task list shows in the original track above its Composer", async () => {
  const socket = await ready("idle", [
    { id: "question", turnId: "turn", kind: "userMessage", status: "completed", text: "분석해 줘" },
  ]);
  await act(async () => {
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      envelope: {
        paneId: "pane",
        epoch: "epoch",
        sequence: 2,
        lifecycle: "idle",
        activeTurns: [],
        row: { seq: 2, timestamp: new Date().toISOString() },
        event: {
          type: "timeline",
          provider: "codex",
          turnId: "turn",
          item: { type: "todo", items: [{ text: "키보드 분석", completed: false }] },
        },
      },
    });
    // The original store commits live events on a frame or after 48 ms, whichever comes first.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  // The track renders the original subagents pill beside the tasks, which reads its sheet host.
  expect(within(container).queryByRole("button", { name: "작업 1개 중 0개 완료" })).not.toBeNull();
  expect(within(container).queryByRole("textbox", COMPOSER)).not.toBeNull();
});

test("a provider subagent row opens its conversation as a Stoa Pane instead of a sheet", async () => {
  await act(async () => root.render({ paneId: "pane", provider: "codex" }));
  const socket = required(Socket.instances[0]);
  const message = snapshot("running");
  // A Host that reads provider subagents for this Pane.
  Object.assign(message.snapshot.providerState, { workspaceFeatures: { providerSubagents: true } });
  await act(async () => {
    socket.open();
    socket.receive(message);
  });
  const timestamp = new Date(1700000000000).toISOString();
  await act(async () => {
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      envelope: {
        paneId: "pane",
        epoch: "epoch",
        sequence: 2,
        lifecycle: "running",
        activeTurns: ["turn"],
        event: { type: "turn_started", provider: "codex", turnId: "turn" },
        subagent: {
          type: "upsert",
          subagent: {
            id: "child",
            parentAgentId: "pane",
            provider: "claude",
            // A finished one: jsdom cannot run the running status ring's animation.
            status: "completed",
            createdAt: timestamp,
            updatedAt: timestamp,
            title: "키보드 분석",
          },
        },
      },
    });
  });
  await act(async () =>
    within(container).getByRole("button", { name: "하위 에이전트 1개" }).click(),
  );
  await act(async () => screen.getByRole("menuitem", { name: "키보드 분석" }).click());
  expect(socket.sent).toContainEqual(
    expect.objectContaining({ type: "openSubagent", subagentId: "child" }),
  );
});

test("first activity can arrive through the stream without a Stoa summary event", async () => {
  vi.useFakeTimers();
  const recorded = vi.spyOn(telemetry, "recordTelemetry");
  try {
    const socket = await ready("idle");
    const request = await sendDraft(socket);
    await act(async () => {
      receiveReceipt(socket, request);
      vi.advanceTimersByTime(250);
      socket.receive({
        type: "provider",
        paneId: "pane",
        streamEpoch: "epoch",
        runtimeSequence: 2,
        envelope: {
          epoch: "epoch",
          sequence: 2,
          lifecycle: "running",
          activeTurns: ["turn"],
          event: { type: "turn_started", provider: "codex", turnId: "turn" },
        },
      });
    });
    const events = recorded.mock.calls.filter(([name]) => name === "agent.first_activity");
    expect(events).toHaveLength(1);
    expect(events[0]?.[1]).toMatchObject({ durationMs: 250, tags: { type: "turn_started" } });
  } finally {
    recorded.mockRestore();
  }
});

function receiveReceipt(
  socket: Socket,
  request: Record<string, unknown>,
  accepted = true,
  code = "accepted",
) {
  socket.receive({
    type: "commandReceipt",
    paneId: "pane",
    operationId: request.operationId,
    accepted,
    code,
  });
}

async function readyWithSpreadsheet() {
  const bytes = new Uint8Array(70 * 1024).fill(42);
  const file = new NodeFile([bytes], `${"한글".repeat(25)}.xlsx`.normalize("NFD"), {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const socket = await ready("idle");
  await act(async () => {
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { files: [file], types: ["Files"], getData: () => "" },
    });
    // The original panel's drop zone surrounds its conversation and composer.
    composer().dispatchEvent(drop);
  });
  await vi.waitFor(() =>
    expect(
      within(container).getByRole("button", { name: "메시지 보내기" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  await vi.waitFor(() => expect(container.textContent).toContain(".xlsx"));
  expect(socket.sent.some((m) => m.type === "uploadStart")).toBe(false);
  await clickSendDraft();
  return {
    socket,
    file,
    start: await vi.waitFor(() => required(socket.sent.find((m) => m.type === "uploadStart"))),
  };
}

test("the original file drop uploads a Korean spreadsheet through Stoa receipts", async () => {
  const { socket, file, start } = await readyWithSpreadsheet();
  expect(start.attachment).toMatchObject({ name: file.name.normalize("NFC"), size: file.size });
  expect(socket.sent.some((m) => m.type === "uploadChunk")).toBe(false);
  await act(async () => receiveReceipt(socket, start));
  const first = required(socket.sent.find((m) => m.type === "uploadChunk"));
  expect(first.offset).toBe(0);
  expect(atob(String(first.data))).toHaveLength(64 * 1024);
  expect(socket.sent.some((m) => m.type === "uploadComplete")).toBe(false);
  await act(async () => receiveReceipt(socket, first));
  const second = required(socket.sent.filter((m) => m.type === "uploadChunk")[1]);
  expect(second.offset).toBe(64 * 1024);
  expect(atob(String(second.data))).toHaveLength(6 * 1024);
  await act(async () => receiveReceipt(socket, second));
  const complete = required(socket.sent.find((m) => m.type === "uploadComplete"));
  expect(socket.sent.some((m) => m.type === "sendMessage")).toBe(false);
  await act(async () =>
    socket.receive({
      type: "attachmentReady",
      paneId: "pane",
      operationId: complete.operationId,
      attachment: start.attachment,
    }),
  );
  const send = await vi.waitFor(() =>
    required(socket.sent.find((message) => isProviderRequest(message, "send"))),
  );
  expect(
    (send.action as { args: { wireAttachments: unknown[] }[] }).args[0]?.wireAttachments,
  ).toEqual([
    expect.objectContaining({ type: "uploaded_file", id: (start.attachment as { id: string }).id }),
  ]);
  await act(async () => providerReply(socket, send));
  expect(composer().value).toBe("");
});

test.each(["uploadStart", "uploadChunk"])(
  "stops at a rejected %s and restores the original draft",
  async (stage) => {
    const { socket, start } = await readyWithSpreadsheet();
    if (stage === "uploadChunk") await act(async () => receiveReceipt(socket, start));
    const request = required(socket.sent.find((m) => m.type === stage));
    const sentCount = socket.sent.length;
    await act(async () => receiveReceipt(socket, request, false, "original upload failure"));
    expect(socket.sent).toHaveLength(sentCount);
    expect(socket.sent.some((m) => m.type === "uploadComplete" || m.type === "sendMessage")).toBe(
      false,
    );
    expect(container.textContent).toContain("original upload failure");
    expect(composer().value).toBe("preserved draft");
  },
);

test("accepted send reconnects with the same operation and message IDs and accepts a receipt-only replay", async () => {
  vi.useFakeTimers();
  const first = await ready("idle");
  const request = await sendDraft(first);
  await act(async () => first.close());
  expect(composer().value).toBe("");
  expect(container.textContent).not.toContain("초안은 보존했습니다");
  await act(async () => vi.advanceTimersByTime(500));
  const second = required(Socket.instances.at(-1));
  await act(async () => second.open());
  expect(second.sent.some((message) => isProviderRequest(message, "send"))).toBe(false);
  await act(async () => second.receive(snapshot("running")));
  const replay = required(second.sent.find((message) => isProviderRequest(message, "send")));
  expect(replay.operationId).toBe(request.operationId);
  expect(replay.action).toEqual(request.action);
  expect(replay.attachmentId).not.toBe(request.attachmentId);
  // The Host's durable operation store executes once and replays only its receipt.
  await act(async () => receiveReceipt(second, replay));
  expect(composer().value).toBe("");
  expect(container.textContent).not.toContain("잘못된 대화 응답");
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(second.sent.filter((message) => isProviderRequest(message, "send"))).toHaveLength(1);
  // A stale socket cannot tear down the replacement or restore its old draft.
  await act(async () => first.close());
  expect(second.readyState).toBe(Socket.OPEN);
});

test("an unknown send outcome is told at once and never resent on a clock", async () => {
  vi.useFakeTimers();
  const socket = await ready("idle");
  const request = await sendDraft(socket);
  await act(async () => receiveReceipt(socket, request, false, "operation_outcome_unknown"));
  await act(async () => vi.advanceTimersByTime(61_000));
  const sends = socket.sent.filter((message) => isProviderRequest(message, "send"));
  expect(sends).toHaveLength(1);
  // The draft stays, with the sentence that says to check the conversation before sending again.
  expect(composer().value).toBe("preserved draft");
  expect(container.textContent).toContain("요청이 처리됐는지 확인하지 못했습니다.");
  expect(container.textContent).not.toContain("operation_outcome_unknown");
});

test("never automatically replays approval commands after reconnect", async () => {
  vi.useFakeTimers();
  const socket = await ready("running", [
    {
      id: "approval",
      turnId: "turn",
      kind: "approval",
      status: "pending",
      title: "Run command?",
      decisions: ["accept", "decline"],
    },
  ]);
  const button = within(container).getByRole("button", { name: "수락" });
  await act(async () => button.click());
  expect(socket.sent.some((message) => message.type === "providerAction")).toBe(true);
  await act(async () => {
    socket.close();
    vi.advanceTimersByTime(1000);
  });
  const second = required(Socket.instances[1]);
  await act(async () => {
    second.open();
    second.receive(snapshot("running"));
    vi.advanceTimersByTime(30_000);
  });
  expect(second.sent.some((message) => isProviderRequest(message, "respond"))).toBe(false);
});

test("a finished answer keeps the original stop control until the provider completes the turn", async () => {
  const answer: AgentTimelineItem = {
    id: "answer",
    turnId: "turn",
    kind: "finalAnswer",
    status: "completed",
    text: "어떤 보험 단계에 연결할까요?",
  };
  const socket = await ready("running", [answer]);
  await act(async () => {
    const editor = composer();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(editor, "");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const stop = { name: "에이전트 중단" };
  expect(within(container).queryByRole("button", stop)).not.toBeNull();
  expect(within(container).queryByLabelText("응답 복사")).toBeNull();
  await act(async () =>
    socket.receive({
      type: "turnState",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      turnId: "turn",
      state: "completed",
    }),
  );
  await act(async () =>
    socket.receive({
      type: "provider",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 3,
      envelope: {
        epoch: "epoch",
        sequence: 2,
        lifecycle: "idle",
        activeTurns: [],
        event: { type: "turn_completed", provider: "codex", turnId: "turn" },
      },
    }),
  );
  expect(within(container).queryByRole("button", { ...stop, hidden: true })).toBeNull();
  // Nothing announces the turn as still working.
  expect(within(container).queryByRole("status", { hidden: true })).toBeNull();
  expect(container.textContent).not.toContain("작업 중");
  expect(container.textContent).toContain(answer.text);
});

test.each(["shared", "loopback"] as const)(
  "reports %s reachability only after a snapshot and clears it on loss",
  async (route) => {
    const changed = vi.fn();
    await act(async () =>
      root.render({ paneId: "pane", provider: "codex", onConnectionChange: changed }),
    );
    const socket = required(Socket.instances[0]);
    socket.route = route;
    await act(async () => socket.open());
    expect(changed).not.toHaveBeenCalledWith(true);
    await act(async () => socket.receive(snapshot("idle")));
    expect(changed).toHaveBeenLastCalledWith(true);
    await act(async () => socket.close());
    expect(changed).toHaveBeenLastCalledWith(false);
  },
);

test.each(["uploadStart", "uploadChunk", "uploadComplete"])(
  "waits without an upload deadline at %s and keeps the draft when the transport disconnects",
  async (stage) => {
    vi.useFakeTimers();
    const { socket, start } = await readyWithSpreadsheet();
    if (stage !== "uploadStart") await act(async () => receiveReceipt(socket, start));
    if (stage === "uploadComplete") {
      const first = required(socket.sent.find((m) => m.type === "uploadChunk"));
      await act(async () => receiveReceipt(socket, first));
      const second = required(socket.sent.filter((m) => m.type === "uploadChunk")[1]);
      await act(async () => receiveReceipt(socket, second));
    }
    expect(socket.sent.some((m) => m.type === stage)).toBe(true);
    await act(async () => vi.advanceTimersByTime(11 * 60 * 1000));
    expect(container.textContent).not.toContain("요청 시간이 초과되었습니다");
    await act(async () => socket.close());
    expect(composer().value).toBe("preserved draft");
    expect(within(container).queryByLabelText("보내는 메시지")).toBeNull();
  },
);

test("an upload waiting for a receipt restores its draft on disconnect", async () => {
  const { socket } = await readyWithSpreadsheet();
  await act(async () => socket.close());
  expect(composer().value).toBe("preserved draft");
  expect(within(container).queryByLabelText("보내는 메시지")).toBeNull();
});

test("a file chosen while the Pane reconnects uploads once it is back instead of failing", async () => {
  vi.useFakeTimers();
  const first = await ready("idle");
  await act(async () => attachButton().click());
  await act(async () => screen.getByRole("menuitem", { name: "파일 업로드" }).click());
  // A file input has no ARIA role, and the original appends this one to the page unlabelled.
  const picker = required(document.querySelector<HTMLInputElement>('body > input[type="file"]'));
  // Android closes the Pane's channel while the system file picker is in front.
  await act(async () => first.close());
  Object.defineProperty(picker, "files", {
    value: [new NodeFile([new Uint8Array([1, 2, 3])], "clip.mp4", { type: "video/mp4" })],
  });
  await act(async () => picker.dispatchEvent(new Event("change")));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(container.textContent).not.toContain("Host 연결이 필요합니다.");
  const second = required(Socket.instances[1]);
  await act(async () => {
    second.open();
    second.receive(snapshot("idle"));
  });
  expect(second.sent.some((m) => m.type === "uploadStart")).toBe(false);
  await clickSendDraft();
  await vi.waitFor(() =>
    expect(second.sent.find((m) => m.type === "uploadStart")?.attachment).toMatchObject({
      name: "clip.mp4",
      mime: "video/mp4",
      size: 3,
    }),
  );
  picker.remove();
});

test("status replay advances the stream without disconnecting the next native event", async () => {
  const socket = await ready("idle");
  await act(async () => {
    socket.receive({
      type: "statusSnapshot",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 2,
      state: "idle",
      turnId: null,
    });
    socket.receive({
      type: "turnState",
      paneId: "pane",
      streamEpoch: "epoch",
      runtimeSequence: 3,
      state: "running",
      turnId: "turn",
    });
  });
  expect(socket.readyState).toBe(Socket.OPEN);
});

/** the Host raised its finished attention: the Host's agent state after the turn ended. Sent as
 * is, since an agent state carries no stream event. */
function finishedAttention(socket: Socket, sequence: number) {
  socket.agent = {
    ...socket.agent,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date(1700000001000).toISOString(),
  };
  const message = {
    type: "provider",
    paneId: "pane",
    streamEpoch: "epoch",
    runtimeSequence: sequence,
    envelope: {
      paneId: "pane",
      epoch: "epoch",
      sequence,
      lifecycle: "idle",
      agent: socket.agent,
      event: { type: "state", lifecycle: "idle" },
    },
  };
  socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
}

function attentionClears(socket: Socket) {
  return socket.sent.filter(
    (message) =>
      isProviderRequest(message, "protocol") &&
      (message.action as { args: Array<{ type: string }> }).args[0]?.type ===
        "clear_agent_attention",
  ).length;
}

/** Lets the panel run its focus effects and dwell timer, sending any resulting read request. */
async function settle(ms = READ_DWELL_MS + 60) {
  await act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let turn = 0; turn < 3; turn += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}

/** The read dwell starts a frame after the reader sees the finish, which a busy machine can
 * delay past any fixed wait; wait for the read itself. */
async function untilRead(socket: Socket) {
  await settle();
  await vi.waitFor(
    async () => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(attentionClears(socket)).toBe(1);
    },
    { timeout: 5000 },
  );
}

/** A compact Tab shows only its focused Pane and keeps the others mounted but hidden. */
function compactPane(shown: boolean, notificationCursor?: () => number | null | undefined) {
  root.render({ paneId: "pane", provider: "codex", focused: shown, notificationCursor }, { shown });
}

test("a Pane shown after it loaded hidden reads the finish the Host raised after dwell", async () => {
  const windowFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const readNotifications = vi.spyOn(api, "readNotifications").mockResolvedValue(undefined);
  window.dispatchEvent(new Event("focus"));
  noteUserInput();
  try {
    await act(async () => compactPane(false, () => 42));
    const socket = required(Socket.instances[0]);
    await act(async () => {
      socket.open();
      socket.receive(snapshot("completed"));
      finishedAttention(socket, 2);
    });
    await settle();
    expect(attentionClears(socket)).toBe(0);
    expect(readNotifications).not.toHaveBeenCalled();

    await act(async () => compactPane(true, () => 42));
    // Passing through briefly does not mark it read yet.
    await settle(80);
    expect(attentionClears(socket)).toBe(0);
    expect(readNotifications).not.toHaveBeenCalled();

    // Staying past the dwell reads both Host attention and Server receipts.
    await untilRead(socket);
    expect(readNotifications).toHaveBeenCalledWith("pane", 42);
  } finally {
    clearUserInput();
    readNotifications.mockRestore();
    windowFocus.mockRestore();
    window.dispatchEvent(new Event("blur"));
  }
});

test("a Pane whose first state comes with its socket reads the finish after user navigation", async () => {
  const windowFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  noteUserInput();
  try {
    await act(async () => root.render({ paneId: "pane", provider: "codex" }));
    const socket = required(Socket.instances[0]);
    // A fast Host answers attach in the same turn the socket opens.
    await act(async () => {
      socket.open();
      socket.receive(snapshot("completed"));
      finishedAttention(socket, 2);
    });
    await untilRead(socket);
  } finally {
    clearUserInput();
    windowFocus.mockRestore();
    window.dispatchEvent(new Event("blur"));
  }
});

test("window focus restoration and shortcut keys never auto-read an already-open Pane", async () => {
  let hasFocus = false;
  const windowFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
  const readNotifications = vi.spyOn(api, "readNotifications").mockResolvedValue(undefined);
  window.dispatchEvent(new Event("blur"));
  clearUserInput();
  try {
    await act(async () =>
      root.render({ paneId: "pane", provider: "codex", notificationCursor: () => 99 }),
    );
    const socket = required(Socket.instances[0]);
    await act(async () => {
      socket.open();
      socket.receive(snapshot("completed"));
      finishedAttention(socket, 2);
    });
    await settle(80);
    expect(attentionClears(socket)).toBe(0);
    expect(readNotifications).not.toHaveBeenCalled();

    // Returning focus to the window (e.g. clicking another tab or Cmd+Tab) must not auto-read.
    hasFocus = true;
    noteUserInput();
    window.dispatchEvent(new Event("focus"));
    const composer = screen.getByRole("textbox");
    composer.focus();
    await settle();
    expect(attentionClears(socket)).toBe(0);
    expect(readNotifications).not.toHaveBeenCalled();

    // Pressing modifier or global shortcut keys inside the focused Pane must not auto-read.
    composer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }),
    );
    composer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    await settle(80);
    expect(attentionClears(socket)).toBe(0);
    expect(readNotifications).not.toHaveBeenCalled();

    // Typing a normal character inside the Pane explicitly reads it immediately.
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await settle(80);
    expect(attentionClears(socket)).toBe(1);
    expect(readNotifications).toHaveBeenCalledWith("pane", 99);
  } finally {
    clearUserInput();
    readNotifications.mockRestore();
    windowFocus.mockRestore();
    window.dispatchEvent(new Event("blur"));
  }
});

test("external shell read clears Host attention and external unread cancels a pending dwell", async () => {
  const windowFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  noteUserInput();
  try {
    await act(async () => root.render({ paneId: "pane", provider: "codex" }));
    const socket = required(Socket.instances[0]);
    await act(async () => {
      socket.open();
      socket.receive(snapshot("completed"));
      finishedAttention(socket, 2);
    });
    // Cancel the armed dwell immediately as an explicit mark-unread action would.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("stoa-agent-read", { detail: { paneId: "pane", read: false } }),
      );
    });
    await settle(READ_DWELL_MS + 150);
    expect(attentionClears(socket)).toBe(0);

    // Explicitly marking read from the shell clears Host attention right away.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("stoa-agent-read", { detail: { paneId: "pane", read: true } }),
      );
    });
    await settle(80);
    expect(attentionClears(socket)).toBe(1);
  } finally {
    clearUserInput();
    windowFocus.mockRestore();
    window.dispatchEvent(new Event("blur"));
  }
});
