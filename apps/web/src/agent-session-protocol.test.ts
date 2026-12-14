// @vitest-environment jsdom

import { StoaDaemonClient } from "@stoa/agent-core/client";
import { providerSubagentKey, subagentDescriptor } from "@stoa/agent-core/subagents";
import type { HostProtocolReply, HostSnapshot } from "@stoa/agent-protocol/host-wire";
import { AgentReportSchema, HostMessageSchema } from "@stoa/agent-protocol/pane-wire";
import { afterEach, expect, test } from "vitest";
import { ConversationController } from "../../../packages/agent-core/src/controller";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const pane = crypto.randomUUID();
  const controller = new ConversationController(pane, "claude");
  const now = "2026-11-20T00:00:00Z";
  let sequence = 0;
  let thinkingOptionId = "medium";
  let turn: string | null = null;

  const snapshot = (): HostSnapshot => ({
    agent: AgentReportSchema.parse({
      id: pane,
      provider: "claude",
      model: "claude-opus-5-5",
      title: null,
      cwd: "/tmp",
      thinkingOptionId,
      status: turn ? "running" : "idle",
      activeTurn: turn ? { turnId: turn, startedAt: now } : null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      createdAt: now,
      updatedAt: now,
      lastUserMessageAt: null,
      requiresAttention: false,
      pendingPermissions: [],
      currentModeId: "default",
      availableModes: [],
      persistence: null,
      labels: {},
    }),
    sequence,
    subagents: [],
    timeline: {
      epoch: "compatibility_session",
      direction: "tail",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      hasOlder: false,
      hasNewer: false,
      startSeq: null,
      endSeq: null,
      rows: [],
    },
  });

  const reply = (request: {
    type: string;
    requestId: string;
    thinkingOptionId?: string;
  }): HostProtocolReply => {
    const requestId = request.requestId;
    if (request.type === "get_providers_snapshot_request") {
      return {
        messages: [
          HostMessageSchema.parse({
            type: "get_providers_snapshot_response",
            payload: {
              requestId,
              generatedAt: now,
              entries: [
                {
                  provider: "claude",
                  enabled: true,
                  status: "ready",
                  label: "Claude",
                  models: [{ provider: "claude", label: "Opus", id: "claude-opus-5-5" }],
                },
              ],
            },
          }),
        ],
      };
    }
    if (request.type !== "set_agent_thinking_request")
      throw Error(`Unexpected request ${request.type}`);
    const accepted = request.thinkingOptionId === "high";
    if (accepted && request.thinkingOptionId) {
      thinkingOptionId = request.thinkingOptionId;
      sequence++;
    }
    return {
      messages: [
        HostMessageSchema.parse({
          type: "set_agent_thinking_response",
          payload: {
            requestId,
            agentId: pane,
            accepted,
            error: accepted ? null : "Invalid effort",
            ...(accepted && turn
              ? {
                  notice: {
                    type: "warning",
                    message: "Thinking level applies next turn",
                    messageText: { kind: "notice.thinkingAppliesNextTurn" },
                  },
                }
              : {}),
          },
        }),
      ],
      ...(accepted ? { snapshot: snapshot() } : {}),
    };
  };
  const host = {
    snapshot: (_id: string) => snapshot(),
    foreground(id: string | null) {
      turn = id;
      sequence++;
      controller.snapshot(snapshot());
    },
  };
  controller.connect({
    call: async (method, args) => {
      if (method !== "protocol") throw Error(`Unexpected method ${method}`);
      return reply(args[0] as Parameters<typeof reply>[0]);
    },
    openSubagent: async () => {},
    openFile() {},
    notify() {},
  });
  cleanup.push(async () => controller.dispose());
  await controller.client.connect();
  controller.snapshot(snapshot());
  const agent = () => {
    const current = controller.model.agent(pane);
    if (!current) throw new Error(`expected agent ${pane}`);
    return current;
  };
  return { host, controller, pane, agent };
}

test("Stoa applies a Claude effort change and preserves it across reconnects", async () => {
  const { host, controller, pane, agent } = await fixture();
  expect(controller.client).toBeInstanceOf(StoaDaemonClient);
  expect(agent().thinkingOptionId).toBe("medium");
  await host.foreground("test-active-turn");
  expect(await controller.client.setAgentThinkingOption(pane, "high")).toEqual({
    type: "warning",
    message: "Thinking level applies next turn",
    messageText: { kind: "notice.thinkingAppliesNextTurn" },
  });
  await host.foreground(null);
  expect(agent().thinkingOptionId).toBe("high");
  controller.setConnected(false);
  controller.setConnected(true);
  const transport = controller.transport;
  if (!transport) throw new Error("expected connected transport");
  controller.dispose();
  controller.connect(transport);
  await controller.client.connect();
  controller.snapshot(await host.snapshot(pane));
  expect(agent().thinkingOptionId).toBe("high");
  await expect(controller.client.setAgentThinkingOption(pane, "invented")).rejects.toThrow();
  expect(agent().thinkingOptionId).toBe("high");
  // Catalog response shape is validated by the real client, including models and defaults.
  expect((await controller.client.getProvidersSnapshot()).entries[0]?.provider).toBe("claude");
}, 30_000);

test("Host snapshots retain and clear attention, errors, options and child status", async () => {
  const { host, controller, pane, agent } = await fixture();
  const snapshot = await host.snapshot(pane);
  const timestamp = new Date().toISOString();
  controller.snapshot({
    ...snapshot,
    agent: {
      ...snapshot.agent,
      thinkingOptionId: "high",
      requiresAttention: true,
      attentionReason: "permission",
      attentionTimestamp: timestamp,
      lastError: "provider error",
      options: { fast_mode: true },
      controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
    },
  });
  expect(agent()).toMatchObject({
    thinkingOptionId: "high",
    requiresAttention: true,
    lastError: "provider error",
    options: { fast_mode: true },
    controls: [{ key: "fast_mode" }],
  });
  controller.snapshot(snapshot);
  expect(agent()).toMatchObject({ requiresAttention: false, lastError: null });
  const subagent = {
    id: "child",
    parentAgentId: pane,
    provider: "claude",
    status: "running",
    createdAt: timestamp,
    updatedAt: timestamp,
    title: "child",
  };
  controller.event({
    paneId: pane,
    agent: snapshot.agent,
    epoch: snapshot.timeline.epoch,
    sequence: snapshot.sequence + 1,
    event: { type: "state" },
    subagent: { type: "upsert", subagent },
  });
  const key = providerSubagentKey(controller.serverId, pane, "child");
  expect(subagentDescriptor(key)?.status).toBe("running");
  controller.snapshot({
    ...snapshot,
    sequence: snapshot.sequence + 2,
    subagents: [{ ...subagent, status: "completed" }],
  });
  expect(subagentDescriptor(key)?.status).toBe("completed");
}, 30_000);

/** An agent_stream message carrying a timeline item from the Host. */
function timelineFrame(item: Record<string, unknown>) {
  return {
    type: "agent_stream",
    payload: {
      agentId: "pane",
      timestamp: "2026-11-16T03:36:20.265Z",
      seq: 7,
      epoch: "epoch",
      event: { type: "timeline", provider: "claude", item },
    },
  };
}

function timelineItem(frame: unknown): unknown {
  return (frame as { payload: { event: { item: unknown } } }).payload.event.item;
}

test("a user message names the agent that sent it, and a Web that does not know the field ignores it", () => {
  const item = {
    type: "user_message",
    text: "done-8",
    messageId: "de2cbc09-9793-4019-bfcf-bf1f11e45695",
    sender: { kind: "agent", name: "general-purpose", taskId: "a1", handback: true },
  };
  const validated = HostMessageSchema.safeParse(timelineFrame(item));
  if (!validated.success) throw validated.error;
  expect(timelineItem(validated.data)).toEqual(item);
  // A sender this Web cannot read is refused rather than shown as the user's message.
  expect(
    HostMessageSchema.safeParse(timelineFrame({ ...item, sender: { kind: "agent" } })).success,
  ).toBe(false);
  // The user_message object accepts keys it does not declare, as a Web released before `sender`
  // accepts that one: the message still applies, and its reducer reads only the text and IDs.
  const later = HostMessageSchema.safeParse(timelineFrame({ ...item, addedLater: { any: 1 } }));
  if (!later.success) throw later.error;
  expect(timelineItem(later.data)).toMatchObject(item);
});

/** An agent_stream frame asking for `request` as the Agent Host sends it to the Web. */
function permissionFrame(request: Record<string, unknown>) {
  const frame = timelineFrame({});
  frame.payload.event = {
    type: "permission_requested",
    provider: "codex",
    request,
  } as unknown as typeof frame.payload.event;
  return frame;
}

test("a request carries the runtime's words beside its English, and words a Web cannot read are dropped", () => {
  const request = {
    id: "permission-1",
    provider: "codex",
    name: "CodexBash",
    kind: "tool",
    title: "Run command: make",
    titleText: { kind: "codex.runCommandOf", params: { command: "make" } },
    actions: [
      {
        id: "implement_resume",
        label: "Implement with Bypass",
        labelText: { kind: "claude.implementWithMode", params: { mode: "bypassPermissions" } },
        behavior: "allow",
      },
    ],
  };
  const validated = HostMessageSchema.safeParse(permissionFrame(request));
  if (!validated.success) throw validated.error;
  expect(
    (validated.data as unknown as ReturnType<typeof permissionFrame>).payload.event,
  ).toMatchObject({ request });
  // Words in a shape this Web does not know leave the request and its English intact.
  const later = HostMessageSchema.safeParse(
    permissionFrame({ ...request, titleText: { kind: "codex.runCommandOf", params: { at: [1] } } }),
  );
  if (!later.success) throw later.error;
  const event = (later.data as unknown as ReturnType<typeof permissionFrame>).payload
    .event as unknown as { request: Record<string, unknown> };
  expect(event.request.title).toBe("Run command: make");
  expect(event.request.titleText).toBeUndefined();
});

test("a user message names the images it sent, and a list a Web cannot read is dropped", () => {
  const item = {
    type: "user_message",
    text: "Compare these",
    messageId: "user-images-2",
    images: [{ mimeType: "image/jpeg" }, { mimeType: "image/heic", omitted: true }],
  };
  const validated = HostMessageSchema.safeParse(timelineFrame(item));
  if (!validated.success) throw validated.error;
  expect(timelineItem(validated.data)).toEqual(item);
  // Images in a shape this Web does not know leave the message and its text intact.
  const later = HostMessageSchema.safeParse(timelineFrame({ ...item, images: [{ bytes: 1 }] }));
  if (!later.success) throw later.error;
  expect(timelineItem(later.data)).toEqual({
    type: "user_message",
    text: "Compare these",
    messageId: "user-images-2",
  });
});

test("a file watch gets a new ID and a fresh snapshot on reconnect", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const client = new StoaDaemonClient({
    dispatch: async (request) => {
      sent.push(request);
    },
    submit: async () => {},
    upload: async () => {
      throw new Error("unexpected file upload");
    },
    features: () => ({}),
  });
  cleanup.push(() => client.close());
  const changes: unknown[] = [];
  const missing = { status: "missing", cwd: "/repo", path: "a.md" };
  const file = {
    status: "ready",
    kind: "text",
    mimeType: "text/plain",
    size: 3,
    cwd: "/repo",
    path: "a.md",
    revision: "v1",
    modifiedAt: "2026-11-20T00:00:00Z",
  };
  const accept = (request: Record<string, unknown>, initial: unknown) =>
    client.deliver({
      type: "fs.file.subscribe.response",
      payload: { requestId: request.requestId, subscriptionId: request.subscriptionId, initial },
    });
  const changed = (request: Record<string, unknown>, version: unknown) =>
    client.deliver({
      type: "fs.file.update",
      payload: { subscriptionId: request.subscriptionId, version },
    });

  await client.connect();
  const opening = client.subscribeFile({ cwd: "/repo", path: "a.md" }, (version) =>
    changes.push(version),
  );
  const first = sent[0];
  if (!first) throw new Error("expected first subscribe request");
  accept(first, missing);
  const watch = await opening;
  expect(watch.initial).toMatchObject(missing);
  expect(changes).toEqual([]);

  client.disconnect();
  await client.connect();
  const second = sent[1];
  if (!second) throw new Error("expected second subscribe request");
  expect(second.subscriptionId).not.toBe(first.subscriptionId);
  changed(first, file);
  expect(changes).toEqual([]);
  accept(second, file);
  expect(changes).toEqual([expect.objectContaining({ revision: "v1" })]);

  const closing = watch.unsubscribe();
  const release = sent[2];
  if (!release) throw new Error("expected unsubscribe request");
  expect(release).toMatchObject({
    type: "fs.file.unsubscribe.request",
    subscriptionId: second.subscriptionId,
  });
  client.deliver({
    type: "fs.file.unsubscribe.response",
    payload: { requestId: release.requestId, subscriptionId: second.subscriptionId },
  });
  await closing;
});
