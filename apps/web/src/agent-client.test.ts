// @vitest-environment jsdom
// How a Pane's client finds the answer to each request it sends its Host.
import { PaneConnectionError, StoaDaemonClient } from "@stoa/agent-core/client";
import type { PaneRequest } from "@stoa/agent-protocol/pane-wire";
import { afterEach, expect, test, vi } from "vitest";

const clients: StoaDaemonClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  vi.useRealTimers();
});

/** A connected client whose requests the test sees and answers. */
async function connected(features: Record<string, boolean> = {}) {
  const sent: PaneRequest[] = [];
  const stale: Array<() => boolean> = [];
  const client = new StoaDaemonClient({
    dispatch: async (request, current) => {
      sent.push(request);
      stale.push(() => !current());
    },
    submit: vi.fn(async () => {}),
    upload: vi.fn(),
    features: () => features,
  });
  clients.push(client);
  await client.connect();
  const last = () => {
    const request = sent.at(-1);
    if (!request) throw new Error("The client sent nothing");
    return request as PaneRequest & Record<string, unknown>;
  };
  return { client, sent, stale, last };
}

function answer(type: string, payload: Record<string, unknown>) {
  return { type, payload };
}

test("a setting's answer carries the Host's note, and a refusal throws its reason", async () => {
  const { client, last } = await connected();
  const changing = client.setAgentMode("pane", "plan");
  const request = last();
  expect(request).toMatchObject({
    type: "set_agent_mode_request",
    agentId: "pane",
    modeId: "plan",
  });
  const note = { type: "info", message: "Applies next turn" };
  client.deliver(
    answer("set_agent_mode_response", {
      requestId: request.requestId,
      agentId: "pane",
      accepted: true,
      error: null,
      notice: note,
    }),
  );
  await expect(changing).resolves.toEqual(note);

  const refused = client.setAgentModel("pane", "unknown");
  client.deliver(
    answer("set_agent_model_response", {
      requestId: last().requestId,
      agentId: "pane",
      accepted: false,
      error: "No such model",
    }),
  );
  await expect(refused).rejects.toThrow("No such model");
});

test("the Host's refusal names the request it refused, and one for another type passes over", async () => {
  const { client, last } = await connected();
  const listing = client.listDirectory("/repo", "src");
  const { requestId } = last();
  client.deliver(
    answer("rpc_error", { requestId, requestType: "fs.file.write.request", error: "Not this" }),
  );
  client.deliver(
    answer("rpc_error", {
      requestId,
      requestType: "file_explorer_request",
      error: "Permission denied",
      code: "denied",
    }),
  );
  await expect(listing).rejects.toThrow(
    "Permission denied requestType=file_explorer_request code=denied",
  );
});

test("an answer of the right type for another subject leaves the request waiting", async () => {
  const { client, last } = await connected();
  const resolving = client.respondToPermissionAndWait("pane", "ask", { behavior: "allow" });
  const settled = vi.fn();
  void resolving.then(settled, settled);
  expect(last()).toMatchObject({ type: "agent_permission_response", requestId: "ask" });
  const resolution = { behavior: "allow" };
  client.deliver(
    answer("agent_permission_resolved", { requestId: "ask", agentId: "other", resolution }),
  );
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  client.deliver(
    answer("agent_permission_resolved", { requestId: "ask", agentId: "pane", resolution }),
  );
  await expect(resolving).resolves.toMatchObject({ agentId: "pane" });
});

test("a request waits for its time limit, and the same ID cannot wait twice", async () => {
  vi.useFakeTimers();
  const { client } = await connected();
  const waiting = client.respondToPermissionAndWait("pane", "ask", { behavior: "allow" }, 1_000);
  const timedOut = expect(waiting).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
  await expect(
    client.respondToPermissionAndWait("pane", "ask", { behavior: "deny" }),
  ).rejects.toThrow("이미 처리 중인 요청입니다.");
  await vi.advanceTimersByTimeAsync(1_000);
  await timedOut;
});

test("losing the Host fails what waits, refuses new requests and makes late answers stale", async () => {
  const { client, last, stale } = await connected();
  const reading = client.readFile("/repo", "a.txt");
  const { requestId } = last();
  client.disconnect();
  await expect(reading).rejects.toBeInstanceOf(PaneConnectionError);
  expect(stale.at(-1)?.()).toBe(true);
  await expect(client.cancelAgent("pane")).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
  });
  // An answer that arrives after the loss belongs to no request.
  await client.connect();
  client.deliver(
    answer("file_explorer_response", { requestId, cwd: "/repo", path: "a.txt", mode: "file" }),
  );
  const closed = new StoaDaemonClient({
    dispatch: async () => {},
    submit: async () => {},
    upload: vi.fn(),
    features: () => ({}),
  });
  await closed.close();
  await expect(closed.connect()).rejects.toBeInstanceOf(PaneConnectionError);
});

test("a request the Pane could not carry fails with the reason and the request's type", async () => {
  const client = new StoaDaemonClient({
    dispatch: async () => {
      throw new Error("Host 연결이 필요합니다.");
    },
    submit: async () => {},
    upload: vi.fn(),
    features: () => ({}),
  });
  clients.push(client);
  await client.connect();
  await expect(client.cancelAgent("pane")).rejects.toThrow(
    "Host 연결이 필요합니다. requestType=cancel_agent_request",
  );
});

test("a file read decodes the Host's bytes either way it sends them", async () => {
  const { client, last } = await connected();
  const file = (content: string, encoding: string) => ({
    path: "a.bin",
    kind: "binary",
    encoding,
    content,
    size: 3,
    modifiedAt: "2026-11-22T00:00:00Z",
  });
  const binary = client.readFile("/repo", "a.bin");
  expect(last()).toMatchObject({ type: "file_explorer_request", mode: "file", path: "a.bin" });
  client.deliver(
    answer("file_explorer_response", {
      requestId: last().requestId,
      cwd: "/repo",
      path: "a.bin",
      mode: "file",
      directory: null,
      error: null,
      file: file("AQID", "base64"),
    }),
  );
  await expect(binary).resolves.toMatchObject({
    bytes: new Uint8Array([1, 2, 3]),
    mime: "application/octet-stream",
  });
  const text = client.readFile("/repo", "a.txt");
  client.deliver(
    answer("file_explorer_response", {
      requestId: last().requestId,
      cwd: "/repo",
      path: "a.txt",
      mode: "file",
      directory: null,
      error: null,
      file: { ...file("한", "utf-8"), mimeType: "text/plain" },
    }),
  );
  await expect(text).resolves.toMatchObject({
    bytes: new TextEncoder().encode("한"),
    mime: "text/plain",
  });
});

test("a draft's agent starts with its prompt, and the Host's failure to start it throws", async () => {
  const { client, last } = await connected();
  const config = { provider: "codex", cwd: "/repo" };
  const starting = client.createAgent({
    config,
    workspaceId: "pane",
    initialPrompt: "",
    clientMessageId: "draft:1",
    images: [],
    idempotencyKey: "draft-key",
  });
  const request = last();
  expect(request).toMatchObject({ type: "create_agent_request", config, workspaceId: "pane" });
  // An empty prompt and empty lists are left out, and the draft's own key stays with the draft.
  expect([request.initialPrompt, request.images, request.idempotencyKey]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  // Another request's status is not this one's answer.
  client.deliver(
    answer("status", {
      requestId: request.requestId,
      agentId: "pane",
      status: "agent_refreshed",
    }),
  );
  client.deliver(
    answer("status", {
      requestId: request.requestId,
      status: "agent_create_failed",
      error: "No such directory",
    }),
  );
  await expect(starting).rejects.toThrow("No such directory");
});

test("a subagent's conversation is read only from a Host that offers it", async () => {
  await expect(
    (await connected()).client.fetchProviderSubagentTimeline("pane", "child"),
  ).rejects.toThrow("하위 에이전트 대화를 보려면 Host를 업데이트하세요.");
  const { client, last } = await connected({ projectedSubagentTimeline: true });
  const reading = client.fetchProviderSubagentTimeline("pane", "child", {
    direction: "before",
    cursor: { epoch: "e", seq: 4 },
    limit: 20,
  });
  expect(last()).toMatchObject({
    type: "agent.provider_subagents.timeline.get.request",
    parentAgentId: "pane",
    subagentId: "child",
    direction: "before",
    cursor: { epoch: "e", seq: 4 },
    limit: 20,
  });
  client.deliver(
    answer("agent.provider_subagents.timeline.get.response", {
      requestId: last().requestId,
      parentAgentId: "pane",
      subagentId: "child",
      provider: "claude",
      error: "Gone",
      direction: "before",
      epoch: "e",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      hasOlder: false,
      hasNewer: false,
      rows: [],
    }),
  );
  await expect(reading).rejects.toThrow("Gone");
});

test("a prompt goes to the Pane's channel with an ID of its own", async () => {
  const submit = vi.fn(async (_request: PaneRequest) => {});
  const client = new StoaDaemonClient({
    dispatch: async () => {},
    submit,
    upload: vi.fn(),
    features: () => ({}),
  });
  clients.push(client);
  await client.sendAgentMessage("pane", "hello", { activeTurnBehavior: "steer" });
  await client.sendAgentMessage("pane", "again", { messageId: "kept" });
  expect(submit.mock.calls.map(([request]) => request)).toEqual([
    expect.objectContaining({
      type: "send_agent_message_request",
      agentId: "pane",
      text: "hello",
      activeTurnBehavior: "steer",
      messageId: expect.any(String),
    }),
    expect.objectContaining({ text: "again", messageId: "kept" }),
  ]);
});
