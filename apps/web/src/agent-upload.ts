import { hashAgentFile } from "./agent-file-hash";
import { AgentChannelLost } from "./agent-message-receipt";
import { watchConnectionActivity } from "./connection-activity";
import type { AgentClientMessage } from "./generated/v3-agent-client-message.schema";
import type { AgentAttachment } from "./generated/v3-agent-daemon-message.schema";
import { text } from "./i18n/text";
import { uuidV7 } from "./ids";

const UPLOAD_CHUNK_BYTES = 64 * 1024;
/** Each attempt after a lost channel sends the whole file again. */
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

export interface UploadInput {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  signal?: AbortSignal;
}

/**
 * The name and declared type an upload reports to the Host. Names are NFC, so a macOS NFD name
 * matches the same text typed elsewhere; an unknown type is sent as a generic file, and the
 * Daemon still checks image signatures against the content.
 */
export function uploadMetadata(fileName: string, mimeType: string) {
  return { name: fileName.normalize("NFC"), mime: mimeType || "application/octet-stream" };
}

/**
 * Stores a file for the Pane on its Host. A send can start while an Android Pane is still
 * reopening its channel after a file picker, so the upload waits for the channel. A lost channel starts the upload over: the
 * Daemon replaces an unfinished attempt for the same attachment and returns a finished one, so a
 * new attempt never stores the file twice.
 */
export async function uploadAttachment(
  channel: UploadChannel,
  { fileName, mimeType, bytes, signal = new AbortController().signal }: UploadInput,
): Promise<AgentAttachment> {
  const attachment: AgentAttachment = {
    id: uuidV7(),
    ...uploadMetadata(fileName, mimeType),
    size: bytes.length,
    sha256: await hashAgentFile(new Blob([bytes as Uint8Array<ArrayBuffer>])),
  };
  for (let attempt = 1; ; attempt++) {
    await waitForChannel(channel, signal);
    try {
      return await sendAttempt(channel, attachment, bytes, signal);
    } catch (error) {
      if (!(error instanceof AgentChannelLost) || attempt === UPLOAD_ATTEMPTS) throw error;
    }
  }
}

async function sendAttempt(
  channel: UploadChannel,
  attachment: AgentAttachment,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  const uploadAttemptId = uuidV7();
  await channel.send({ type: "uploadStart", uploadAttemptId, attachment }, signal);
  for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
    signal.throwIfAborted();
    await channel.send(
      {
        type: "uploadChunk",
        uploadAttemptId,
        fileId: attachment.id,
        offset,
        data: bytesBase64(bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES)),
      },
      signal,
    );
  }
  signal.throwIfAborted();
  return (await channel.send(
    { type: "uploadComplete", uploadAttemptId, fileId: attachment.id },
    signal,
  )) as AgentAttachment;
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
