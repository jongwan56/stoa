import type { HostUpload } from "@stoa/agent-core/client";
import { hashAgentFile } from "./agent-file-hash";
import { AgentChannelLost } from "./agent-message-receipt";
import { watchConnectionActivity } from "./connection-activity";
import type { AgentClientMessage } from "./generated/v3-agent-client-message.schema";
import type { AgentAttachment } from "./generated/v3-agent-daemon-message.schema";
import { text } from "./i18n/text";
import { uuidV7 } from "./ids";

const UPLOAD_CHUNK_BYTES = 64 * 1024;
/** At most half a MiB of file data in flight, in wire order. */
const WINDOW_BYTES = 8 * UPLOAD_CHUNK_BYTES;
const UPLOAD_ATTEMPTS = 3;
/** How long an upload waits for its channel, counted only while the client can connect. */
const UPLOAD_CHANNEL_WAIT_MS = 20_000;

type ClientMessage<T extends AgentClientMessage["type"]> = Extract<AgentClientMessage, { type: T }>;
export type UploadCommand =
  | Pick<ClientMessage<"uploadStart">, "type" | "uploadAttemptId" | "attachment">
  | Pick<ClientMessage<"uploadChunk">, "type" | "uploadAttemptId" | "fileId" | "offset" | "data">
  | Pick<ClientMessage<"uploadComplete">, "type" | "uploadAttemptId" | "fileId">;

/** The Pane channel an upload travels on. */
export interface UploadChannel {
  /** Resolves once the channel carries commands. Rejects when `signal` aborts or the channel is
   * closed for good, not while it reconnects. */
  whenReady(signal: AbortSignal): Promise<void>;
  /** Resolves once the Host accepts the command, with the stored attachment for
   * `uploadComplete`. Rejects with `AgentChannelLost` when the channel closes first. */
  send(command: UploadCommand, signal: AbortSignal): Promise<unknown>;
}

export type UploadInput = HostUpload;

/**
 * The name and declared type an upload reports to the Host. Names are NFC, so a macOS NFD name
 * matches the same text typed elsewhere; an unknown type is sent as a generic file, and the
 * Daemon still checks image signatures against the content.
 */
export function uploadMetadata(fileName: string, mimeType: string) {
  return { name: fileName.normalize("NFC"), mime: mimeType || "application/octet-stream" };
}

/** Keep both IDs across reconnects so the Host can recognize its staged bytes. */
export async function uploadAttachment(
  channel: UploadChannel,
  { fileName, mimeType, blob, progress, signal = new AbortController().signal }: UploadInput,
): Promise<AgentAttachment> {
  const attachment: AgentAttachment = {
    id: uuidV7(),
    ...uploadMetadata(fileName, mimeType),
    size: blob.size,
    sha256: await hashAgentFile(blob, signal),
  };
  const uploadAttemptId = uuidV7();
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    await waitForChannel(channel, signal);
    try {
      const resume = await channel.send(
        { type: "uploadStart", uploadAttemptId, attachment },
        signal,
      );
      // A fresh upload and a pre-resume Daemon both omit the offset.
      let offset = resume === undefined ? 0 : resume;
      if (
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > blob.size
      )
        throw new Error("Invalid upload offset");
      progress?.(offset);
      while (offset < blob.size) {
        signal.throwIfAborted();
        const bytes = new Uint8Array(await blob.slice(offset, offset + WINDOW_BYTES).arrayBuffer());
        signal.throwIfAborted();
        if (!bytes.length) throw new Error("Truncated upload");
        const receipts = [];
        for (let i = 0; i < bytes.length; i += UPLOAD_CHUNK_BYTES) {
          receipts.push(
            channel.send(
              {
                type: "uploadChunk",
                uploadAttemptId,
                fileId: attachment.id,
                offset: offset + i,
                data: bytesBase64(bytes.subarray(i, i + UPLOAD_CHUNK_BYTES)),
              },
              signal,
            ),
          );
        }
        await Promise.all(receipts);
        offset += bytes.length;
        progress?.(offset);
      }
      signal.throwIfAborted();
      return (await channel.send(
        { type: "uploadComplete", uploadAttemptId, fileId: attachment.id },
        signal,
      )) as AgentAttachment;
    } catch (error) {
      if (!(error instanceof AgentChannelLost) || attempt === UPLOAD_ATTEMPTS) throw error;
    }
  }
}

/** Android pauses Pane channels while another app, such as the file picker, is in front, and the
 * network can be offline. Time spent that way does not count toward the wait. */
async function waitForChannel(channel: UploadChannel, signal: AbortSignal) {
  signal.throwIfAborted();
  const wait = new AbortController();
  const cancel = () => wait.abort(signal.reason);
  let timer: number | undefined;
  let remaining = UPLOAD_CHANNEL_WAIT_MS;
  let started: number | undefined;
  const arm = (active: boolean) => {
    const now = performance.now();
    if (started !== undefined) remaining -= now - started;
    started = active ? now : undefined;
    window.clearTimeout(timer);
    timer = active
      ? window.setTimeout(
          () => wait.abort(new Error(text("connection.errors.uploadNoHost"))),
          Math.max(0, remaining),
        )
      : undefined;
  };
  const activity = watchConnectionActivity((active) => arm(active && activity.online));
  signal.addEventListener("abort", cancel, { once: true });
  arm(activity.active && activity.online);
  try {
    await channel.whenReady(wait.signal);
  } finally {
    window.clearTimeout(timer);
    activity.dispose();
    signal.removeEventListener("abort", cancel);
  }
}

function bytesBase64(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
