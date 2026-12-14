import type { AgentDaemonMessage } from "./generated/v3-agent-daemon-message.schema";

type SnapshotMessage = Extract<AgentDaemonMessage, { type: "snapshot" }>;
type TransferMessage = SnapshotMessage;

interface PendingTransfer {
  type: TransferMessage["type"];
  count: number;
  chunks: Map<number, TransferMessage>;
}

const MAX_TRANSFER_CHUNKS = 256;
const MAX_OPAQUE_BYTES = 128 * 1024 * 1024;
const MAX_PENDING_TRANSFERS = 4;

export class AgentTransferAssembler {
  private readonly pending = new Map<string, PendingTransfer>();
  private readonly opaque = new Map<
    string,
    { owner: string; count: number; bytes: number; chunks: Map<number, string> }
  >();

  accept(message: AgentDaemonMessage): AgentDaemonMessage | null {
    if (message.type === "provider") {
      const value = this.restoreOpaque(
        message.envelope,
        `${message.paneId}:${message.streamEpoch}:${message.runtimeSequence}`,
      );
      return value === incomplete ? null : { ...message, envelope: value };
    }
    if (message.type === "providerActionResult" && message.result.type === "provider") {
      const value = this.restoreOpaque(
        message.result.value,
        `${message.paneId}:${message.attachmentId}:${message.operationId}`,
      );
      return value === incomplete ? null : { ...message, result: { ...message.result, value } };
    }
    if (message.type !== "snapshot") return message;
    if (
      !Number.isSafeInteger(message.chunkCount) ||
      !Number.isSafeInteger(message.chunkIndex) ||
      message.chunkCount < 1 ||
      message.chunkCount > MAX_TRANSFER_CHUNKS ||
      message.chunkIndex < 0 ||
      message.chunkIndex >= message.chunkCount
    ) {
      throw new Error("invalid Agent transfer bounds");
    }
    let transfer = this.pending.get(message.transferId);
    if (!transfer) {
      if (this.pending.size >= MAX_PENDING_TRANSFERS)
        throw new Error("too many pending Agent transfers");
      transfer = { type: message.type, count: message.chunkCount, chunks: new Map() };
      this.pending.set(message.transferId, transfer);
    }
    if (transfer.type !== message.type || transfer.count !== message.chunkCount) {
      this.pending.delete(message.transferId);
      throw new Error("inconsistent Agent transfer metadata");
    }
    const previous = transfer.chunks.get(message.chunkIndex);
    if (previous && JSON.stringify(previous) !== JSON.stringify(message)) {
      this.pending.delete(message.transferId);
      throw new Error("conflicting Agent transfer chunk");
    }
    transfer.chunks.set(message.chunkIndex, message);
    if (transfer.chunks.size !== transfer.count) return null;
    this.pending.delete(message.transferId);
    const chunks = Array.from({ length: transfer.count }, (_, index) => transfer.chunks.get(index));
    if (chunks.some((chunk) => !chunk)) throw new Error("incomplete Agent transfer");
    return assembleSnapshot(chunks as SnapshotMessage[], (value) =>
      this.restoreOpaque(value, `${message.paneId}:${message.transferId}`),
    );
  }

  private restoreOpaque(value: unknown, owner: string): unknown | typeof incomplete {
    const fragment = readFragment(value);
    if (!fragment) return value;
    let transfer = this.opaque.get(fragment.id);
    if (!transfer) {
      if (this.opaque.size >= MAX_PENDING_TRANSFERS)
        throw new Error("too many pending provider transfers");
      transfer = { owner, count: fragment.count, bytes: 0, chunks: new Map() };
      this.opaque.set(fragment.id, transfer);
    }
    if (transfer.owner !== owner || transfer.count !== fragment.count)
      throw new Error("inconsistent provider transfer identity");
    const previous = transfer.chunks.get(fragment.index);
    if (previous !== undefined && previous !== fragment.text)
      throw new Error("conflicting provider transfer chunk");
    if (previous === undefined) {
      transfer.bytes += new TextEncoder().encode(fragment.text).length;
      if (transfer.bytes > MAX_OPAQUE_BYTES)
        throw new Error("provider transfer exceeds memory limit");
      transfer.chunks.set(fragment.index, fragment.text);
    }
    if (transfer.chunks.size !== transfer.count) return incomplete;
    this.opaque.delete(fragment.id);
    return JSON.parse(
      Array.from({ length: transfer.count }, (_, index) => transfer.chunks.get(index)).join(""),
    );
  }

  reset() {
    this.pending.clear();
    this.opaque.clear();
  }
}

function assembleSnapshot(
  chunks: SnapshotMessage[],
  restore: (value: unknown) => unknown,
): SnapshotMessage {
  const first = chunks[0];
  if (!first) throw new Error("empty Agent snapshot transfer");
  for (const chunk of chunks) {
    if (
      chunk.paneId !== first.paneId ||
      chunk.attachmentId !== first.attachmentId ||
      chunk.snapshot.streamEpoch !== first.snapshot.streamEpoch ||
      chunk.snapshot.runtimeSequence !== first.snapshot.runtimeSequence
    ) {
      throw new Error("inconsistent Agent snapshot transfer");
    }
  }
  let providerState: unknown;
  for (const chunk of chunks) {
    if (chunk.snapshot.providerState !== undefined) {
      providerState = restore(chunk.snapshot.providerState);
    }
  }
  if (providerState === incomplete) throw new Error("incomplete provider snapshot");
  return {
    ...first,
    chunkIndex: 0,
    chunkCount: 1,
    snapshot: {
      ...first.snapshot,
      ...(providerState !== undefined ? { providerState } : {}),
      items: chunks.flatMap((chunk) => chunk.snapshot.items),
    },
  };
}

const incomplete = Symbol("incomplete provider payload");
interface OpaqueFragment {
  id: string;
  index: number;
  count: number;
  text: string;
}
function readFragment(value: unknown): OpaqueFragment | null {
  if (!value || typeof value !== "object" || !("stoaTransfer" in value)) return null;
  const fragment = value.stoaTransfer;
  if (!fragment || typeof fragment !== "object") throw new Error("invalid provider transfer");
  const { id, index, count, text } = fragment as Partial<OpaqueFragment>;
  if (
    typeof id !== "string" ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_TRANSFER_CHUNKS ||
    index < 0 ||
    index >= count ||
    typeof text !== "string"
  )
    throw new Error("invalid provider transfer bounds");
  return { id, index, count, text };
}
