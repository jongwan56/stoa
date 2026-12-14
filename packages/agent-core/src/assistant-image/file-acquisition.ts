/**
 * An image an answer shows from a file on the Pane's Host: read through the Pane's client and kept
 * on this device under an id that stays the same for the same file at the same place in the
 * conversation, so a preview kept before is found again after a reconnect.
 */
import { fileNameOfPath } from "@stoa/agent-core/attachment-source";
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import type { HostFile } from "@stoa/agent-core/client";
import { hostImageAttachmentId, hostImageFetchKey } from "@stoa/agent-core/image-acquisitions";
import type { AssistantImageSourceResolution } from "@stoa/agent-core/utils/assistant-image-source";

/** How the image reaches this device: the Host's file and this device's attachment bytes. */
export interface HostImageAccess {
  readFile(cwd: string, path: string): Promise<HostFile>;
  keep(image: {
    id: string;
    bytes: Uint8Array;
    mimeType: string;
    fileName: string | null;
  }): Promise<KeptAttachment>;
}

/** An image to bring to this device, by the key its cached preview goes under. */
export interface ImageFetch {
  key: string;
  load(): Promise<KeptAttachment>;
}

/**
 * The fetch of a Host file image, or null when `source` is not a Host file. Without `host` (no
 * client yet) the fetch keeps its key and fails with `unavailable`, as it does when the file is
 * not an image.
 */
export function hostImageFetch(image: {
  source: AssistantImageSourceResolution | null;
  host: HostImageAccess | null;
  serverId?: string;
  occurrenceKey: string;
  unavailable: string;
}): ImageFetch | null {
  const { source, host, serverId, occurrenceKey, unavailable } = image;
  if (source?.kind !== "file_rpc") return null;
  const where = { serverId, occurrenceKey };
  return {
    key: hostImageFetchKey({ ...where, cwd: source.cwd, path: source.path }),
    async load() {
      const file = await host?.readFile(source.cwd, source.path);
      if (!host || file?.kind !== "image") throw new Error(unavailable);
      const path = file.path || source.path;
      return host.keep({
        id: hostImageAttachmentId({
          ...where,
          path,
          mimeType: file.mime,
          size: file.size,
          modifiedAt: file.modifiedAt,
          byteLength: file.bytes.byteLength,
        }),
        bytes: file.bytes,
        mimeType: file.mime,
        fileName: fileNameOfPath(path),
      });
    },
  };
}
