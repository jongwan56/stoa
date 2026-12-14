import { expect, test } from "vitest";
import type { AgentDaemonMessage } from "./generated/v3-agent-daemon-message.schema";
import { AgentTransferAssembler } from "./agent-transfer";

const ids = {
  pane: "01990000-0000-7000-8000-000000000001",
  attachment: "01990000-0000-7000-8000-000000000002",
  transfer: "01990000-0000-7000-8000-000000000003",
};

function snapshot(index: number, count = 2): AgentDaemonMessage {
  return {
    type: "snapshot",
    paneId: ids.pane,
    attachmentId: ids.attachment,
    transferId: ids.transfer,
    chunkIndex: index,
    chunkCount: count,
    snapshot: {
      streamEpoch: "01990000-0000-7000-8000-000000000004",
      runtimeSequence: 9,
      turnId: null,
      state: "idle",
      items: [
        {
          id: `item-${index}`,
          turnId: "turn",
          kind: "finalAnswer",
          status: "completed",
          files: [],
          questions: [],
          decisions: [],
          truncated: false,
          attachments: [],
          context: [],
          steps: [],
        },
      ],
      historyComplete: true,
      metadata: {
        provider: "codex",
        providerName: "Codex",
        capabilities: {},
        config: {},
        models: [],
        permissionProfiles: [],
        contextUsage: null,
      },
    },
  };
}

test("publishes a snapshot only after every indexed chunk arrives", () => {
  const transfers = new AgentTransferAssembler();
  const first = snapshot(0);
  const second = snapshot(1);
  if (first.type !== "snapshot" || second.type !== "snapshot") throw new Error("snapshot expected");
  expect(transfers.accept(second)).toBeNull();
  const complete = transfers.accept(first);
  expect(complete?.type).toBe("snapshot");
  if (complete?.type !== "snapshot") throw new Error("snapshot expected");
  expect(complete.snapshot.items.map((item) => item.id)).toEqual(["item-0", "item-1"]);
});

test("rejects inconsistent transfer metadata instead of publishing partial state", () => {
  const transfers = new AgentTransferAssembler();
  expect(transfers.accept(snapshot(0))).toBeNull();
  expect(() => transfers.accept(snapshot(1, 3))).toThrow("inconsistent");
});

function fragments(value: unknown, id = "opaque") {
  const text = JSON.stringify(value),
    middle = Math.floor(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)].map((text, index) => ({
    stoaTransfer: { id, index, count: 2, text },
  }));
}
function nativeMessage(envelope: unknown, runtimeSequence = 10): AgentDaemonMessage {
  return {
    type: "provider",
    paneId: ids.pane,
    streamEpoch: ids.transfer,
    runtimeSequence,
    envelope,
  };
}

test("opaque provider events and RPC history reassemble independently with Korean and JSON escapes", () => {
  const assembler = new AgentTransferAssembler();
  const event = {
    sequence: 3,
    event: { type: "timeline", item: { text: '한글 😀 "quote" \\ \\n\n새 메시지' } },
  };
  const history = {
    rows: [event],
    pendingPermissions: [{ id: "question", input: { questions: [{ question: "선택?" }] } }],
  };
  const live = fragments(event, "live"),
    rpc = fragments(history, "rpc");
  const result = (value: unknown): AgentDaemonMessage => ({
    type: "providerActionResult",
    paneId: ids.pane,
    attachmentId: ids.attachment,
    operationId: ids.transfer,
    result: { type: "provider", value },
  });
  expect(assembler.accept(nativeMessage(live[1]))).toBeNull();
  expect(assembler.accept(result(rpc[0]))).toBeNull();
  expect(assembler.accept(nativeMessage(live[1]))).toBeNull();
  expect(assembler.accept(nativeMessage(live[0]))).toEqual(nativeMessage(event));
  expect(assembler.accept(result(rpc[1]))).toEqual(result(history));
});

test("a snapshot stays invisible until both the delivery and provider payload are complete", () => {
  const assembler = new AgentTransferAssembler(),
    value = { timeline: { rows: [{ item: { text: "full native history" } }] } };
  const parts = fragments(value);
  const first = snapshot(0),
    second = snapshot(1);
  if (first.type !== "snapshot" || second.type !== "snapshot") throw new Error("snapshot expected");
  first.snapshot.providerState = parts[0];
  second.snapshot.providerState = parts[1];
  expect(assembler.accept(first)).toBeNull();
  const complete = assembler.accept(second);
  if (complete?.type !== "snapshot") throw new Error("snapshot expected");
  expect(complete.snapshot.providerState).toEqual(value);
  expect(complete.snapshot.items).toHaveLength(2);
});

test("conflicting duplicates and provider fragments from another event are rejected", () => {
  const assembler = new AgentTransferAssembler(),
    parts = fragments({ text: "history" });
  const firstPart = parts[0];
  if (!firstPart) throw new Error("expected first fragment");
  expect(assembler.accept(nativeMessage(firstPart))).toBeNull();
  expect(() => assembler.accept(nativeMessage(parts[1], 11))).toThrow("identity");
  expect(() =>
    assembler.accept(
      nativeMessage({ stoaTransfer: { ...firstPart.stoaTransfer, text: "corrupted" } }),
    ),
  ).toThrow("conflicting");
  assembler.reset();
  const original = snapshot(0),
    changed = snapshot(0);
  expect(assembler.accept(original)).toBeNull();
  if (changed.type !== "snapshot") throw new Error("snapshot expected");
  changed.snapshot.state = "running";
  expect(() => assembler.accept(changed)).toThrow("conflicting");
  assembler.reset();
  expect(assembler.accept(nativeMessage(parts[0]))).toBeNull();
  expect(assembler.accept(nativeMessage(parts[1]))).toEqual(nativeMessage({ text: "history" }));
});
