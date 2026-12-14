import { readAttachment } from "@stoa/agent-core/attachment-bytes";
import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { currentDraftOwner } from "@stoa/agent-core/draft-owner";
import { type DraftContent, userAttachmentSchema } from "@stoa/agent-core/draft-storage";
import { keepBlob } from "@stoa/agent-core/pane-attachments";
import { uploadFiles } from "@stoa/agent-core/prompt-actions";
import { api } from "../../api";
import { base64url, fromBase64url, utf8 } from "../../e2e/bytes";
import { deriveAesKey, label, openSalted, sealSalted } from "../../e2e/crypto";
import { RefreshKeys } from "../../e2e/draft-key";

export async function prepareFiles(
  client: StoaDaemonClient,
  items: TrayAttachment[],
  signal: AbortSignal,
  progress: Parameters<typeof uploadFiles>[3],
) {
  const files = items
    .filter((item) => item.kind === "local_file")
    .map(async ({ metadata }) => {
      if (!metadata.fileName) throw new Error("Missing file name");
      return {
        fileName: metadata.fileName,
        mimeType: metadata.mimeType,
        blob: await readAttachment(metadata.storageKey),
      };
    });
  const uploaded = await uploadFiles(client, await Promise.all(files), signal, progress);
  let index = 0;
  return items.map((item) => {
    if (item.kind !== "local_file") return item;
    const file = uploaded[index++];
    if (!file) throw new Error("Missing uploaded file");
    return file;
  });
}

const chunkSize = 512 * 1024;

export type Snapshot = DraftContent & { context: boolean };
export class SyncPaused extends Error {}
export class PendingFiles extends Error {
  constructor(readonly preview: string) {
    super("Draft upload in progress");
  }
}
export function draftTransfer(
  device: string,
  pane: string,
  first: boolean,
  keys: { root: CryptoKey; commitment: string; historical: Map<string, CryptoKey> },
) {
  const parts = new Map<string, string[]>();
  const scope = label(`personal-draft/${pane}/${first ? "first" : "agent"}`);
  const derive = (salt: Uint8Array<ArrayBuffer>) => deriveAesKey(keys.root, salt, scope);
  async function request(action: object) {
    if (!currentDraftOwner()) throw new Error("Draft owner changed");
    const reply = await api.personalDraft(device, pane, {
      commitment: keys.commitment,
      first,
      ...action,
    });
    if (reply.refresh) throw new RefreshKeys();
    return reply;
  }
  const uploading = new Map<string, { started: number; ids: string[] }>();
  async function upload(file: KeptAttachment, pause?: () => boolean) {
    const previous = parts.get(file.id);
    if (previous) return previous;
    const blob = await readAttachment(file.storageKey);
    let progress = uploading.get(file.id);
    if (!progress || Date.now() - progress.started > 23 * 3600000) {
      progress = { started: Date.now(), ids: [] };
      uploading.set(file.id, progress);
    }
    const { ids } = progress;
    for (let offset = ids.length * chunkSize; offset < blob.size; offset += chunkSize) {
      if (pause?.()) throw new SyncPaused();
      const id = crypto.randomUUID();
      const bytes = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
      const data = base64url(await sealSalted(derive, utf8(`part/${id}`), bytes));
      await request({ action: "put", id, data });
      ids.push(id);
    }
    uploading.delete(file.id);
    parts.set(file.id, ids);
    return ids;
  }
  // Publish an encrypted warning first. Another device must not send the previous
  // text alone while an attachment is still in flight.
  async function stage(input: Snapshot, revision: number) {
    const pending = input.attachments.flatMap((item) =>
      (item.kind === "image" || item.kind === "local_file") && !parts.has(item.metadata.id)
        ? [item.metadata.fileName ?? item.metadata.mimeType]
        : [],
    );
    if (!pending.length) return;
    const ready = input.attachments.filter(
      (item) =>
        !(item.kind === "image" || item.kind === "local_file") || parts.has(item.metadata.id),
    );
    return (await save({ ...input, attachments: ready }, revision, { pending })).revision;
  }
  async function save(
    input: Snapshot,
    revision: number,
    options: {
      sending?: boolean;
      claim?: string;
      pending?: string[];
      pause?: () => boolean;
      retry?: boolean;
    },
  ): Promise<{ revision: number; operation: string }> {
    const { sending = false, claim, pending, pause, retry = true } = options;
    const operation = crypto.randomUUID();
    const refs = new Set<string>();
    const attachments = [];
    for (const item of input.attachments) {
      if (item.kind !== "image" && item.kind !== "local_file") {
        attachments.push(item);
        continue;
      }
      const ids = await upload(item.metadata, pause);
      for (const id of ids) refs.add(id);
      const { fileName, mimeType, byteSize } = item.metadata;
      attachments.push({ kind: item.kind, fileName, mimeType, byteSize, ids });
    }
    const bytes = utf8(JSON.stringify({ ...input, attachments, pending }));
    const sealed =
      input.text || attachments.length || sending || pending
        ? base64url(await sealSalted(derive, utf8(`manifest/${revision + 1}/${operation}`), bytes))
        : null;
    const result = await request({
      action: "save",
      revision,
      operation,
      sealed,
      parts: [...refs],
      sending,
      claim,
    });
    if (result.missingParts && retry) {
      parts.clear();
      uploading.clear();
      return save(input, revision, { ...options, retry: false });
    }
    if (result.revision !== revision + 1) throw new Error("Invalid draft revision");
    return { revision: result.revision, operation };
  }
  async function open(
    remote: Awaited<ReturnType<typeof request>>,
    discardPending = false,
  ): Promise<Snapshot> {
    if (!remote.sealed) return { text: "", attachments: [], context: false };
    const current = remote.commitment === keys.commitment;
    const root = current ? keys.root : keys.historical.get(remote.commitment ?? "");
    if (!root) throw new Error("Unknown draft generation");
    const decrypt = (salt: Uint8Array<ArrayBuffer>) => deriveAesKey(root, salt, scope);
    const bytes = await openSalted(
      decrypt,
      utf8(`manifest/${remote.revision}/${remote.operation}`),
      fromBase64url(remote.sealed),
    );
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!discardPending && Array.isArray(value.pending))
      throw new PendingFiles([value.text, ...value.pending].join("\n"));
    if (
      typeof value.text !== "string" ||
      typeof value.context !== "boolean" ||
      !Array.isArray(value.attachments)
    )
      throw new Error("Invalid draft");
    const attachments: DraftContent["attachments"] = [];
    for (const item of value.attachments) {
      if (item.kind !== "image" && item.kind !== "local_file") {
        // An attachment that no longer reads is left out; the draft keeps its text and the rest.
        const read = userAttachmentSchema.safeParse(item);
        if (read.success) attachments.push(read.data);
        continue;
      }
      const chunks: Blob[] = [];
      for (const id of item.ids) {
        const { data } = await request({ action: "get", id });
        if (!data) throw new Error("Missing draft part");
        chunks.push(new Blob([await openSalted(decrypt, utf8(`part/${id}`), fromBase64url(data))]));
      }
      const blob = new Blob(chunks, { type: item.mimeType });
      if (blob.size !== item.byteSize) throw new Error("Truncated draft attachment");
      const metadata = await keepBlob({ blob, fileName: item.fileName, mimeType: item.mimeType });
      if (current) parts.set(metadata.id, item.ids);
      attachments.push({ kind: item.kind, metadata });
    }
    return { text: value.text, attachments, context: value.context };
  }
  async function reserve(input: Snapshot, revision: number) {
    for (const item of input.attachments) {
      if (item.kind === "local_file" || item.kind === "image")
        await readAttachment(item.metadata.storageKey);
    }
    const operation = crypto.randomUUID();
    const result = await request({ action: "reserve", revision, operation });
    if (result.claim !== operation || result.revision !== revision)
      throw new Error("Draft reservation failed");
    return { operation, revision };
  }
  const release = (revision: number, claim: string) =>
    request({ action: "release", revision, claim });
  return {
    reserve,
    release,
    stage,
    save,
    open,
    read: (known?: number) => request({ action: "read", known }),
  };
}
