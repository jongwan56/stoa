/**
 * What the Pane does with the bytes of attachments: keeps them, reads them for the agent, lends an
 * address to show them, and sweeps what nothing refers to any more. A sweep never takes bytes
 * whose keeping started before it, nor any kept while it runs.
 */
import { leasedAttachmentIds } from "@stoa/agent-core/attachment-leases";
import type { BytesToKeep, KeptAttachment } from "@stoa/agent-core/attachments/types";
import { paneAttachmentBytes as bytes } from "./attachment-store";

/** Keeping in progress, so a sweep that starts now waits for it. */
const keeping = new Set<Promise<KeptAttachment>>();
/** Ids kept while a sweep is running; they stay until the last running sweep ends. */
const keptMidSweep = new Set<string>();
let runningSweeps = 0;
/** Sweeps and the keeping that waits for them run one after another on this chain. */
let queue: Promise<void> = Promise.resolve();

function keep(input: BytesToKeep): Promise<KeptAttachment> {
  const kept = queue.then(async () => {
    const file = await bytes.keep(input);
    if (runningSweeps > 0) keptMidSweep.add(file.id);
    return file;
  });
  keeping.add(kept);
  return kept.finally(() => keeping.delete(kept));
}

/** What to call kept bytes: an id to keep them under, their type and their file name. */
type Naming = Omit<BytesToKeep, "source">;

/** Keeps a Blob (or a `File`). */
export const keepBlob = ({ blob, ...naming }: Naming & { blob: Blob }) =>
  keep({ ...naming, source: { kind: "blob", blob } });

/** Keeps raw bytes. */
export const keepBytes = ({ bytes, ...naming }: Naming & { bytes: Uint8Array }) =>
  keep({ ...naming, source: { kind: "bytes", bytes } });

/** An unreadable image fails the whole send so it can never silently lose an attachment. */
export async function encodeImagesForAgent(images: readonly KeptAttachment[] | undefined) {
  if (!images?.length) return undefined;
  return Promise.all(
    images.map(async (image) => ({ data: await bytes.base64(image), mimeType: image.mimeType })),
  );
}

/** Borrows an address that shows `file`; give it back with {@link returnPreviewUrl}. */
export const lendPreviewUrl = (file: KeptAttachment) => bytes.lendUrl(file);

/** Gives back an address {@link lendPreviewUrl} lent for `attachment`. */
export async function returnPreviewUrl({
  attachment,
  url,
}: {
  attachment: KeptAttachment;
  url: string;
}) {
  await bytes.giveBackUrl?.(attachment, url);
}

/** Drops the bytes of attachments taken out before they were sent; a failure is only logged. */
export async function discardAttachments(files: readonly KeptAttachment[] | undefined) {
  if (!files?.length) return;
  await Promise.all(
    files.map((file) =>
      bytes.remove(file).catch((error: unknown) => {
        console.warn("[attachments] Failed to delete attachment", { id: file.id, error });
      }),
    ),
  );
}

/**
 * Drops the kept bytes no draft names (`referenced`) and no preview holds a lease on. Bytes being
 * kept when the sweep starts are waited for and spared; keeping asked for later waits for the sweep.
 */
export function sweepAttachments(referenced: ReadonlySet<string>): Promise<void> {
  const pending = [...keeping];
  runningSweeps += 1;
  const sweep = queue.then(async () => {
    const settled = await Promise.allSettled(pending);
    const spared = new Set([...referenced, ...leasedAttachmentIds(), ...keptMidSweep]);
    for (const outcome of settled) if (outcome.status === "fulfilled") spared.add(outcome.value.id);
    await bytes.sweep(spared);
  });
  queue = sweep.catch(() => {});
  return sweep.finally(() => {
    runningSweeps -= 1;
    if (runningSweeps === 0) keptMidSweep.clear();
  });
}
