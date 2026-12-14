// @vitest-environment jsdom

import { createPaneModel, livePaneModels } from "@stoa/agent-core/pane-model";
import { createUserMessage, type UserMessageItem } from "@stoa/agent-core/transcript";
import { afterEach, expect, test, vi } from "vitest";
import {
  nativeImageKey,
  omittedImageKey,
  paneAttachmentBytes,
} from "../../../packages/agent-core/src/attachment-store";
import {
  ConversationController,
  type ConversationTransport,
} from "../../../packages/agent-core/src/controller";
import type { AgentServices } from "../../../packages/agent-core/src/services";
import { providerFixture } from "./agent-test-fixtures";

const controllers: ConversationController[] = [];
/** A mounted Pane `stoa:pane` whose services are `services`; the returned function closes it. */
function paneServices(services: Partial<AgentServices>) {
  const model = createPaneModel("stoa:pane");
  model.setServices(services as AgentServices);
  return () => model.dispose();
}
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});
async function fixture() {
  const controller = new ConversationController(crypto.randomUUID(), "codex");
  controllers.push(controller);
  const call = vi.fn<ConversationTransport["call"]>().mockImplementation(async (method, args) => {
    if (method === "protocol") {
      const request = args[0] as {
        type: string;
        agentId: string;
        requestId: string;
        response: unknown;
      };
      if (request.type === "file_explorer_request")
        return {
          messages: [
            {
              type: "file_explorer_response",
              payload: {
                requestId: request.requestId,
                cwd: "/tmp",
                path: "image.png",
                mode: "file",
                directory: null,
                error: null,
                file: {
                  path: "image.png",
                  kind: "image",
                  mimeType: "image/png",
                  encoding: "base64",
                  content: "AQID",
                  size: 3,
                  modifiedAt: "2026-10-12T00:00:00Z",
                },
              },
            },
          ],
        };
      if (request.type === "agent_permission_response")
        return {
          messages: [
            {
              type: "agent_permission_resolved",
              payload: {
                agentId: request.agentId,
                requestId: request.requestId,
                resolution: request.response,
              },
            },
          ],
        };
    }
    return null;
  });
  const notify = vi.fn();
  controller.connect({
    call,
    openSubagent: async () => {},
    openFile() {},
    notify,
  });
  await controller.client.connect();
  const snapshot = providerFixture([
    { id: "native", turnId: "turn", kind: "userMessage", status: "completed", text: "원본 메시지" },
  ]);
  controller.snapshot(snapshot);
  const { model } = controller;
  const conversation = model.conversation(controller.paneId);
  return { controller, call, notify, snapshot, model, conversation };
}
test("uses original reducers to retain older rows across snapshots and ignores duplicate events", async () => {
  const { controller, call, snapshot, model, conversation } = await fixture();
  const firstRow = snapshot.timeline.rows[0];
  if (!firstRow) throw new Error("expected initial timeline row");
  const older = {
    ...snapshot.timeline,
    direction: "before",
    startSeq: 0,
    endSeq: 0,
    hasOlder: false,
    rows: [
      {
        ...firstRow,
        seq: 0,
        seqStart: 0,
        seqEnd: 0,
        item: { type: "user_message", messageId: "old", text: "외부 세션의 첫 메시지" },
      },
    ],
  };
  call.mockResolvedValueOnce(older);
  await controller.history({ direction: "before" });
  controller.snapshot(snapshot);
  const rows = [...conversation.head(), ...conversation.tail()];
  expect(rows.filter((row) => row.kind === "user_message").map((row) => row.text)).toEqual([
    "외부 세션의 첫 메시지",
    "원본 메시지",
  ]);
  const permission = {
    type: "permission_requested",
    provider: "codex",
    request: {
      id: "ask",
      provider: "codex",
      kind: "question",
      name: "AskUserQuestion",
      input: {
        questions: [
          { header: "A", question: "A" },
          { header: "B", question: "B" },
        ],
      },
    },
  };
  controller.event({
    epoch: "epoch",
    sequence: 2,
    lifecycle: "running",
    activeTurns: ["turn"],
    agent: { ...snapshot.agent, pendingPermissions: [permission.request] },
    stream: permission,
    event: permission,
  });
  controller.event({
    epoch: "epoch",
    sequence: 2,
    lifecycle: "running",
    activeTurns: ["turn"],
    agent: { ...snapshot.agent, pendingPermissions: [permission.request] },
    stream: permission,
    event: permission,
  });
  expect(model.permissions().size).toBe(1);
  controller.snapshot(snapshot); // An older attach response cannot erase a newer waiting request.
  expect(model.permissions().size).toBe(1);
});
test("never applies an old history response after a timeline replacement", async () => {
  const { controller, call, snapshot, conversation } = await fixture();
  let deliver!: (value: unknown) => void;
  call.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const pending = controller.history({ direction: "before" });
  controller.snapshot({
    ...snapshot,
    timeline: {
      ...snapshot.timeline,
      epoch: "rewound",
      rows: [],
      startSeq: null,
      endSeq: null,
      reset: true,
    },
  });
  deliver(snapshot.timeline);
  await pending;
  expect(conversation.tail()).toEqual([]);
  expect(conversation.range()?.epoch).not.toBe("epoch");
});
test("keeps pending requests and reports a disconnected response without calling the provider", async () => {
  const { controller, call, notify, model, snapshot } = await fixture();
  controller.event({
    epoch: "epoch",
    sequence: 2,
    lifecycle: "running",
    activeTurns: [],
    agent: {
      ...snapshot.agent,
      pendingPermissions: [{ id: "ask", provider: "codex", kind: "other", name: "NativeRequest" }],
    },
    event: {
      type: "permission_requested",
      provider: "codex",
      request: { id: "ask", provider: "codex", kind: "other", name: "NativeRequest" },
    },
  });
  controller.setConnected(false);
  expect(model.permissions().size).toBe(1);
  await expect(
    controller.client.respondToPermissionAndWait(controller.paneId, "ask", { behavior: "allow" }),
  ).rejects.toThrow("Host 연결");
  expect(call).not.toHaveBeenCalled();
  controller.setConnected(true);
  const cause = new Error("다른 기기가 응답했습니다");
  call.mockRejectedValueOnce(cause);
  const response = controller.client.respondToPermissionAndWait(controller.paneId, "ask", {
    behavior: "allow",
  });
  await expect(response).rejects.toThrow("다른 기기");
  expect(notify).toHaveBeenCalledOnce();
  expect(notify.mock.calls[0]?.[0]).toBe(cause);
});
test("retains in-flight replies and preserves every answer and original attachment DTO", async () => {
  const { controller, call } = await fixture();
  let finish!: (value: unknown) => void;
  call.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const response = {
    behavior: "allow" as const,
    updatedInput: { answers: { A: "파랑", B: "크게" } },
  };
  const pending = controller.client.respondToPermissionAndWait(controller.paneId, "ask", response);
  expect(controller.busy()).toBe(true);
  expect(call).toHaveBeenCalledWith("protocol", [
    expect.objectContaining({ type: "agent_permission_response", requestId: "ask", response }),
  ]);
  finish({
    messages: [
      {
        type: "agent_permission_resolved",
        payload: { agentId: controller.paneId, requestId: "ask", resolution: response },
      },
    ],
  });
  await pending;
  expect(controller.busy()).toBe(false);
  const attachment = {
    type: "uploaded_file" as const,
    id: "owned",
    path: "owned",
    fileName: "photo.png",
    mimeType: "image/png",
    size: 3,
  };
  await controller.client.sendAgentMessage(controller.paneId, "첨부 메시지", {
    messageId: "client",
    images: [],
    attachments: [attachment],
  });
  expect(call).toHaveBeenCalledWith("send", [
    { text: "첨부 메시지", images: [], wireAttachments: [attachment] },
    "client",
    "interrupt",
  ]);
  expect((await controller.client.readFile("/", "image.png")).bytes).toEqual(
    new Uint8Array([1, 2, 3]),
  );
});

test("an obsolete Host queue is ignored; the original local queue drains through send", async () => {
  const { controller, snapshot, model, call } = await fixture();
  controller.snapshot({
    ...snapshot,
    composerQueue: { messages: [{ id: "obsolete", text: "shared" }] },
  });
  expect(model.queues().get(controller.paneId)).toBeUndefined();
  model.queue.write(
    () => new Map([[controller.paneId, [{ id: "local", text: "queued prompt", attachments: [] }]]]),
  );
  controller.event({
    epoch: snapshot.timeline.epoch,
    sequence: 2,
    lifecycle: "running",
    agent: {
      ...snapshot.agent,
      status: "running",
      activeTurn: { turnId: "live", startedAt: null },
    },
    stream: { type: "turn_started", provider: "codex", turnId: "live" },
    event: { type: "turn_started", provider: "codex", turnId: "live" },
  });
  controller.event({
    epoch: snapshot.timeline.epoch,
    sequence: 3,
    lifecycle: "idle",
    agent: snapshot.agent,
    stream: { type: "turn_completed", provider: "codex", turnId: "live" },
    event: { type: "turn_completed", provider: "codex", turnId: "live" },
  });
  await vi.waitFor(() =>
    expect(call).toHaveBeenCalledWith("send", [
      expect.objectContaining({ text: "queued prompt" }),
      expect.any(String),
      "steer",
    ]),
  );
  expect(model.queues().get(controller.paneId)).toEqual([]);
});

test("the logical client stays live across outer relay loss and long receipt waits", async () => {
  const { controller, call } = await fixture();
  vi.useFakeTimers();
  try {
    let accept!: (value: unknown) => void;
    call.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    const settled = vi.fn();
    const sending = controller.client.sendAgentMessage(controller.paneId, "durable", {
      messageId: "same-message",
    });
    void sending.then(settled, settled);
    controller.setConnected(false);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(settled).not.toHaveBeenCalled();
    expect(controller.client.isConnected).toBe(true);
    controller.setConnected(true);
    accept(null);
    await sending;
    expect(call).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("workspace reconnect keeps the original client and repairs its owned file subscription", async () => {
  const { controller, call, model } = await fixture();
  let subscriptions = 0;
  call.mockImplementation(async (_method, args) => {
    const request = args[0] as { type: string; requestId: string; subscriptionId: string };
    if (request.type === "fs.file.subscribe.request") {
      subscriptions++;
      return {
        messages: [
          {
            type: "fs.file.subscribe.response",
            payload: {
              requestId: request.requestId,
              subscriptionId: request.subscriptionId,
              initial: {
                status: "ready",
                cwd: "/tmp",
                path: "a.txt",
                size: 1,
                modifiedAt: "2026-10-12T00:00:00Z",
                revision: `v${subscriptions}`,
              },
            },
          },
        ],
      };
    }
    if (request.type === "fs.file.unsubscribe.request")
      return {
        messages: [
          {
            type: "fs.file.unsubscribe.response",
            payload: { requestId: request.requestId, subscriptionId: request.subscriptionId },
          },
        ],
      };
    return { messages: [] };
  });
  const client = controller.client;
  const update = vi.fn();
  const subscription = await client.subscribeFile({ cwd: "/tmp", path: "a.txt" }, update);
  expect(subscriptions).toBe(1);
  controller.setWorkspaceConnected(false);
  expect(model.client()).toBe(client);
  controller.setWorkspaceConnected(true);
  await vi.waitFor(() => expect(subscriptions).toBe(2));
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ revision: "v2" })),
  );
  expect(controller.client).toBe(client);
  await subscription.unsubscribe();
});

test("downloads take the Host's token for the path and hand only the token to Stoa", async () => {
  const controller = new ConversationController(crypto.randomUUID(), "codex");
  controllers.push(controller);
  const requests: { type: string; cwd: string; path: string }[] = [];
  const downloadFile = vi.fn<NonNullable<ConversationTransport["downloadFile"]>>(async () => {});
  controller.connect({
    call: async (method, args) => {
      const request = args[0] as { type: string; cwd: string; path: string; requestId: string };
      if (method !== "protocol" || request.type !== "file_download_token_request") return null;
      requests.push(request);
      const missing = request.path === "missing.mp4";
      return {
        messages: [
          {
            type: "file_download_token_response",
            payload: {
              requestId: request.requestId,
              cwd: request.cwd,
              path: request.path,
              token: missing ? null : "token-1",
              fileName: missing ? null : "clip.mp4",
              mimeType: missing ? null : "video/mp4",
              size: missing ? null : 3,
              error: missing ? "File not found" : null,
            },
          },
        ],
      };
    },
    openSubagent: async () => {},
    openFile() {},
    notify() {},
    downloadFile,
  });
  await controller.client.connect();
  const report = { info: vi.fn(), error: vi.fn() };
  await controller.downloadFile("/work", "media/clip.mp4", report);
  expect(requests).toMatchObject([
    { type: "file_download_token_request", cwd: "/work", path: "media/clip.mp4" },
  ]);
  expect(downloadFile).toHaveBeenCalledWith({ token: "token-1", fileName: "clip.mp4", report });
  await expect(controller.downloadFile("/work", "missing.mp4", report)).rejects.toThrow(
    "File not found",
  );
  expect(downloadFile).toHaveBeenCalledOnce();
});

test("a message an earlier automation sent stays the user message the agent's record holds", async () => {
  const { controller, conversation } = await fixture();
  const text = "Scheduled run · PR watch · #3\n\nCheck the PR.";
  controller.snapshot({
    ...providerFixture([
      {
        id: "native",
        turnId: "turn",
        kind: "userMessage",
        status: "completed",
        text: "원본 메시지",
      },
      { id: "scheduled", turnId: "next", kind: "userMessage", status: "completed", text },
    ]),
    sequence: 3,
  });
  const rows = conversation.tail();
  expect(rows.filter((row) => row.kind === "user_message").map((row) => row.text)).toEqual([
    "원본 메시지",
    text,
  ]);
  expect(rows.some((row) => row.kind === "notification")).toBe(false);
});

// Stoa: a sent image's bytes are read from the agent's record through the Pane's Host (0037).
test("the attachment store reads sent images from the Pane's Host, not this browser", async () => {
  const attachmentUrl = vi.fn(
    async (image: { messageId: string; index: number }) =>
      `https://stoa.test/downloads/${image.messageId}-${image.index}`,
  );
  const release = paneServices({ attachmentUrl });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
  );
  try {
    const store = paneAttachmentBytes;
    const attachment = {
      id: "stoa-native-message-1-0",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: nativeImageKey("stoa:pane", "message-1", 0),
      createdAt: 0,
    };
    await expect(store.lendUrl(attachment)).resolves.toBe(
      "https://stoa.test/downloads/message-1-0",
    );
    // Rewind and resend read the bytes again.
    await expect(store.base64(attachment)).resolves.toBe("AQID");
    // The Host's image is not this browser's to release or delete.
    await store.giveBackUrl?.(attachment, "https://stoa.test/downloads/message-1-0");
    await store.remove(attachment);
    expect(attachmentUrl).toHaveBeenCalledWith({ messageId: "message-1", index: 0 });
  } finally {
    release();
    vi.unstubAllGlobals();
  }
});

// Stoa: a sent message's images come from its agent's native record (patch 0037).
test("user messages show the images their agent's record names", async () => {
  const { controller, snapshot, conversation } = await fixture();
  const users = () =>
    conversation.tail().filter((row): row is UserMessageItem => row.kind === "user_message");
  // A message of images alone, one the agent did not read between two it did.
  const item = {
    type: "user_message",
    text: "",
    clientMessageId: "client-9",
    messageId: "client-9",
    images: [
      { mimeType: "image/png" },
      { mimeType: "image/heic", omitted: true },
      { mimeType: "image/jpeg" },
    ],
  };
  controller.event({
    epoch: "epoch",
    sequence: 4,
    lifecycle: "idle",
    activeTurns: [],
    agent: snapshot.agent,
    stream: { type: "timeline", provider: "codex", item },
    event: { type: "timeline", provider: "codex", item },
    row: { seq: 2, timestamp: new Date(1700000001000).toISOString() },
  });
  await vi.waitFor(() =>
    expect(users().find((row) => row.clientMessageId === "client-9")?.images).toEqual([
      expect.objectContaining({
        mimeType: "image/png",
        storageKey: nativeImageKey(controller.serverId, "client-9", 0),
      }),
      expect.objectContaining({
        mimeType: "image/heic",
        storageKey: omittedImageKey(controller.serverId, "client-9", 1),
      }),
      expect.objectContaining({
        mimeType: "image/jpeg",
        storageKey: nativeImageKey(controller.serverId, "client-9", 1),
      }),
    ]),
  );
});

test("the attachment store reads a sent image from its agent's record through the Pane", async () => {
  const attachmentUrl = vi.fn(
    async (ref: unknown) => `https://stoa.test/downloads/${JSON.stringify(ref)}`,
  );
  const release = paneServices({ attachmentUrl });
  try {
    const store = paneAttachmentBytes;
    const attachment = (storageKey: string) => ({
      id: "stoa-native-client-9-0",
      mimeType: "image/jpeg",
      storageType: "web-indexeddb" as const,
      storageKey,
      createdAt: 0,
    });
    await store.lendUrl(attachment(nativeImageKey("stoa:pane", "client/9", 1)));
    expect(attachmentUrl).toHaveBeenCalledWith({ messageId: "client/9", index: 1 });
    // An image the agent did not read has no bytes to read.
    await expect(
      store.lendUrl(attachment(omittedImageKey("stoa:pane", "client/9", 0))),
    ).rejects.toThrow("did not read");
    expect(attachmentUrl).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

// A Pane's state goes with it: nothing the closed Pane held stays reachable from the page.
test("disposing the controller lets go of the Pane's rows, agent and client", async () => {
  const { controller, model, conversation } = await fixture();
  expect(conversation.tail().length).toBeGreaterThan(0);
  expect([...livePaneModels()]).toContain(model);
  controller.dispose();
  expect(conversation.tail()).toEqual([]);
  expect(model.agent(controller.paneId)).toBeUndefined();
  expect(model.client()).toBeNull();
  expect([...livePaneModels()]).not.toContain(model);
});

// A new agent's Pane replaces its draft's: the prompt the draft sent shows there at once, with the
// draft's wording, and the Host's copy of it merges into that row when the record arrives.
test("the Pane replacing a draft shows its first prompt before the Host's record, once", async () => {
  const paneId = crypto.randomUUID();
  const draft = createPaneModel(`stoa:${paneId}`);
  const first = createUserMessage({
    clientMessageId: "draft:initial-message",
    text: "Fix the login redirect",
    timestamp: new Date(1700000000000),
  });
  draft.handOffFirstPrompt(paneId, first);
  draft.dispose();

  const controller = new ConversationController(paneId, "codex");
  controllers.push(controller);
  const conversation = controller.model.conversation(paneId);
  expect(conversation.tail()).toEqual([first]);

  controller.connect({
    call: async () => null,
    openSubagent: async () => {},
    openFile() {},
    notify() {},
  });
  await controller.client.connect();
  const snapshot = providerFixture([
    { id: "host-1", turnId: "turn", kind: "userMessage", status: "completed", text: first.text },
  ]);
  const [row] = snapshot.timeline.rows;
  if (!row) throw new Error("The fixture needs the Host's copy of the prompt");
  Object.assign(row.item, { clientMessageId: first.clientMessageId });
  controller.snapshot(snapshot);
  const prompts = conversation.tail().filter((item) => item.kind === "user_message");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({
    text: first.text,
    clientMessageId: first.clientMessageId,
    messageId: "host-1",
  });
});

test("a pressed stop stays shown through the Host's reports of the turn until the Host answers it", async () => {
  const { controller, snapshot, model, conversation } = await fixture();
  const { epoch } = snapshot.timeline;
  const running = {
    ...snapshot.agent,
    status: "running",
    activeTurn: { turnId: "live", startedAt: null },
  };
  const started = { type: "turn_started", provider: "codex", turnId: "live" };
  controller.event({
    epoch,
    sequence: 2,
    lifecycle: "running",
    agent: running,
    stream: started,
    event: started,
  });
  const services = model.services.peek();
  const press = services?.beginCancellation() ?? -1;
  expect(conversation.turn()).toMatchObject({ running: true, stopping: true });

  const retry = { type: "turn_retry", provider: "codex", retry: null, turnId: "live" };
  controller.event({ epoch, sequence: 3, lifecycle: "running", agent: running, event: retry });
  expect(conversation.turn().stopping).toBe(true);

  services?.settleCancellation(press);
  expect(conversation.turn()).toMatchObject({ running: true, stopping: false });
});

test("loading older history keeps a live follow-up reply that arrived without a trailing turn end", async () => {
  const { controller, call, snapshot, conversation } = await fixture();
  const { epoch } = snapshot.timeline;
  const followUp = {
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "백그라운드 작업 완료 후 최종 답변" },
  };
  controller.event({
    epoch,
    sequence: 2,
    lifecycle: "idle",
    activeTurns: [],
    agent: snapshot.agent,
    stream: followUp,
    event: followUp,
    row: { seq: 2, timestamp: new Date(1700000005000).toISOString() },
  });
  await vi.waitFor(() =>
    expect(conversation.head()).toMatchObject([
      { kind: "assistant_message", text: "백그라운드 작업 완료 후 최종 답변" },
    ]),
  );

  const baseRow = snapshot.timeline.rows[0];
  if (!baseRow) throw new Error("expected initial timeline row");
  call.mockResolvedValueOnce({
    ...snapshot.timeline,
    direction: "before",
    window: { minSeq: 0, maxSeq: 2, nextSeq: 3 },
    startSeq: 0,
    endSeq: 0,
    hasOlder: false,
    hasNewer: true,
    rows: [
      {
        ...baseRow,
        seq: 0,
        seqStart: 0,
        seqEnd: 0,
        item: { type: "user_message", messageId: "old", text: "이전 요청" },
      },
    ],
  });
  await controller.history({ direction: "before", cursor: { epoch, seq: 1 } });

  expect(conversation.hasNewer()).toBe(false);
  expect(conversation.range()).toEqual({ epoch, startSeq: 0, endSeq: 2 });
  expect(
    [...conversation.tail(), ...conversation.head()]
      .filter((row) => row.kind === "user_message" || row.kind === "assistant_message")
      .map((row) => row.text),
  ).toEqual(["이전 요청", "원본 메시지", "백그라운드 작업 완료 후 최종 답변"]);
});
