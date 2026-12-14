/**
 * What the Composer does with a prompt and its attachments, apart from drawing them: sending a
 * prompt to the agent (shown at once, until the Host takes or refuses it), keeping prompts in the
 * queue while a turn runs, uploading files, keeping picked images, and cancelling the turn.
 */
import type { ChosenFile } from "@stoa/agent-core/attachments/selected-file";
import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import {
  isContextAttachment,
  ownAttachments,
} from "@stoa/agent-core/attachments/workspace-attachment-utils";
import type { SendMessageOptions, StoaDaemonClient } from "@stoa/agent-core/client";
import { attachmentsToSend } from "@stoa/agent-core/composer/attachments/submit";
import { UPLOAD_LIMIT_BYTES } from "@stoa/agent-core/file-formats";
import type { PickedImage } from "@stoa/agent-core/hooks/image-attachment-picker";
import { text as localized } from "@stoa/agent-core/i18n/text";
import type { MessageSubmissionRejectionOutcome } from "@stoa/agent-core/submission-state";
import {
  createUserMessage,
  generateMessageId,
  type UserMessageItem,
} from "@stoa/agent-core/transcript";
import type { ActiveTurnBehavior } from "@stoa/agent-protocol/pane-wire";

/** A prompt the Composer hands over: the words, the Pane's directory and the attachments. */
export interface ComposerPrompt {
  text: string;
  cwd: string;
  attachments: TrayAttachment[];
  /** Send now even while a turn runs, instead of queueing. */
  forceSend?: boolean;
}

/** A prompt waiting in the queue for the running turn to end. */
export interface QueuedPrompt {
  id: string;
  text: string;
  attachments: TrayAttachment[];
}

/** The Pane's queues, one per agent. */
export interface PromptQueue {
  read(agentId: string): QueuedPrompt[];
  write(change: (queues: Map<string, QueuedPrompt[]>) => Map<string, QueuedPrompt[]>): void;
}

/** Where a sent prompt is shown until the Host takes it, or taken back when it refuses. */
export interface PromptSubmissions {
  begin(agentId: string, message: UserMessageItem): void;
  accept(agentId: string, clientMessageId: string): void;
  reject(agentId: string, clientMessageId: string): MessageSubmissionRejectionOutcome;
}

/** What goes with a prompt on the wire. */
type PromptWire = Required<Pick<SendMessageOptions, "messageId" | "images" | "attachments">> &
  Pick<SendMessageOptions, "activeTurnBehavior">;

/** The Host as the Composer sends to it. */
export type PromptHost = Pick<StoaDaemonClient, "uploadFile"> & {
  sendAgentMessage(agentId: string, text: string, wire: PromptWire): Promise<unknown>;
};

export interface SendPromptInput {
  client: PromptHost;
  agentId: string;
  text: string;
  attachments: TrayAttachment[];
  /** The images' bytes as the wire carries them. */
  encodeImages(images: KeptAttachment[]): Promise<{ data: string; mimeType: string }[] | undefined>;
  submission: PromptSubmissions;
  activeTurnBehavior?: ActiveTurnBehavior;
  /** The running turn, which a steering prompt joins. */
  activeTurnId?: string;
}

/**
 * Sends a prompt. It shows in the conversation at once and stays once the Host takes it; a refused
 * prompt is taken back and the refusal thrown to the caller.
 */
export async function sendPrompt(input: SendPromptInput): Promise<void> {
  const { client, agentId, text, submission, activeTurnBehavior } = input;
  const { images, attachments } = attachmentsToSend(input.attachments);
  const messageId = generateMessageId();
  submission.begin(
    agentId,
    createUserMessage({
      clientMessageId: messageId,
      text,
      timestamp: new Date(),
      images,
      attachments,
      turnId: activeTurnBehavior === "steer" ? input.activeTurnId : undefined,
    }),
  );
  try {
    const wire: PromptWire = {
      messageId,
      images: (await input.encodeImages(images)) ?? [],
      attachments,
    };
    if (activeTurnBehavior) wire.activeTurnBehavior = activeTurnBehavior;
    await client.sendAgentMessage(agentId, text, wire);
  } catch (error) {
    submission.reject(agentId, messageId);
    throw error;
  }
  submission.accept(agentId, messageId);
}

interface QueueTarget {
  queue: PromptQueue;
  agentId: string;
}

function changeQueue(
  { queue, agentId }: QueueTarget,
  change: (prompts: QueuedPrompt[]) => QueuedPrompt[],
): void {
  queue.write((queues) => {
    const before = queues.get(agentId) ?? [];
    const after = change(before);
    if (after === before) return queues;
    const next = new Map(queues);
    next.set(agentId, after);
    return next;
  });
}

/** Queues a prompt, trimmed; a prompt of nothing but blanks and no attachments is not queued. */
export function queuePrompt(
  target: QueueTarget & { text: string; attachments: TrayAttachment[] },
): QueuedPrompt | null {
  const text = target.text.trim();
  if (text === "" && target.attachments.length === 0) return null;
  const prompt: QueuedPrompt = { id: generateMessageId(), text, attachments: target.attachments };
  changeQueue(target, (prompts) => [...prompts, prompt]);
  return prompt;
}

/** Takes the queued prompt `id` out of the queue, if it is still there. */
function takeQueued(target: QueueTarget, id: string): QueuedPrompt | undefined {
  // The queue drains on its own as turns end, so the prompt is looked up inside the change.
  let taken: QueuedPrompt | undefined;
  changeQueue(target, (prompts) => {
    taken = prompts.find((prompt) => prompt.id === id);
    return taken ? prompts.filter((prompt) => prompt !== taken) : prompts;
  });
  return taken;
}

/**
 * Takes a queued prompt back into the Composer: its words and the attachments the user added, not
 * the context Stoa attached. Null when it already left the queue.
 */
export function takeQueuedForEditing(target: QueueTarget & { id: string }) {
  const prompt = takeQueued(target, target.id);
  if (!prompt) return null;
  return { text: prompt.text, attachments: ownAttachments(prompt.attachments) };
}

export type SendQueuedResult =
  | { status: "missing" }
  | { status: "submitted" }
  | { status: "failed"; cause: unknown };

/**
 * Sends a queued prompt now. It leaves the queue first, so it is sent once; a send that fails
 * puts it back at the front.
 */
export async function sendQueuedNow(
  target: QueueTarget & {
    id: string;
    send(prompt: Pick<QueuedPrompt, "text" | "attachments">): Promise<void>;
  },
): Promise<SendQueuedResult> {
  const prompt = takeQueued(target, target.id);
  if (!prompt) return { status: "missing" };
  try {
    await target.send({ text: prompt.text, attachments: prompt.attachments });
    return { status: "submitted" };
  } catch (error) {
    changeQueue(target, (prompts) =>
      prompts.some(({ id }) => id === prompt.id) ? prompts : [prompt, ...prompts],
    );
    return { status: "failed", cause: error };
  }
}

/** Keeps the images the user picks; none when the picker is cancelled. */
export async function keepPickedImages(
  pick: () => Promise<PickedImage[] | null>,
  keep: (image: PickedImage) => Promise<KeptAttachment>,
): Promise<KeptAttachment[]> {
  const images = (await pick()) ?? [];
  return Promise.all(images.map((image) => keep(image)));
}

type UploadedFile = Extract<TrayAttachment, { kind: "file" }>;

function tooLarge(fileName: string): Error {
  return new Error(localized("composer.errors.fileTooLarge", { size: "50MB", fileName }));
}

/**
 * Uploads files to the Host as attachments. Every file is read and checked against the size limit
 * before any is sent, so a batch with a file too large or unreadable sends none of them.
 */
export async function uploadFiles(
  client: PromptHost,
  files: readonly ChosenFile[],
): Promise<UploadedFile[]> {
  const read = await readChosenFiles(files);
  const uploaded: UploadedFile[] = [];
  for (const upload of read) {
    const { file, error } = await client.uploadFile(upload);
    if (error || !file) throw new Error(error ?? "Upload failed.");
    uploaded.push({ kind: "file", attachment: file });
  }
  return uploaded;
}
export async function readChosenFiles(files: readonly ChosenFile[]) {
  // The size a file chooser reports turns a file away early; the bytes read decide.
  const reported = files.find((file) => (file.size ?? 0) > UPLOAD_LIMIT_BYTES);
  if (reported) throw tooLarge(reported.fileName);
  const read = [];
  for (const file of files) {
    const bytes = await file.readBytes();
    if (bytes.byteLength > UPLOAD_LIMIT_BYTES) throw tooLarge(file.fileName);
    read.push({ fileName: file.fileName, mimeType: file.mimeType, bytes });
  }
  return read;
}

/** The attachments without the one at `index`. A removed image's kept bytes are released. */
export function withoutAttachment<T extends TrayAttachment>(
  attachments: readonly T[],
  index: number,
  release: (images: KeptAttachment[]) => Promise<void> | void,
): T[] {
  const removed = attachments[index];
  if (removed?.kind === "image" || removed?.kind === "local_file") void release([removed.metadata]);
  return attachments.filter((_, at) => at !== index);
}

/** Opens an attachment where it is read: an image larger, a workspace item in its Pane, a link outside. */
export function openAttachment(
  attachment: TrayAttachment,
  open: {
    image(metadata: KeptAttachment): void;
    workspace(attachment: TrayAttachment): void;
    external(url: string): void;
  },
): void {
  if (attachment.kind === "image") open.image(attachment.metadata);
  else if (
    attachment.kind === "local_file" ||
    attachment.kind === "file" ||
    attachment.kind === "workspace_file"
  )
    return;
  else if (isContextAttachment(attachment)) open.workspace(attachment);
  else open.external(attachment.item.url);
}

/** Asks the Host to cancel the running turn, unless there is none or it is already cancelling. */
export function cancelTurn(input: {
  client: { cancelAgent(agentId: string): Promise<void> | void } | null;
  agentId: string;
  running: boolean;
  cancelling: boolean;
  connected: boolean;
}): Promise<void> | null {
  const { client, agentId } = input;
  if (!client || !input.connected || !input.running || input.cancelling) return null;
  return (async () => client.cancelAgent(agentId))();
}
