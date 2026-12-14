/**
 * The images among what a person pastes or drops on a Composer, and keeping them on this device as
 * attachments. Only raster images count; other files are left to the caller.
 */
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { rasterImageType } from "@stoa/agent-core/file-formats";
import { keepBlob } from "@stoa/agent-core/pane-attachments";

/** A raster image file and its type. */
type ImageFile = { file: File; mimeType: string };

/** The parts of a paste's `DataTransfer` this reads. */
interface Pasted {
  items?: ArrayLike<{ kind?: string; type?: string; getAsFile?(): File | null }> | null;
}

/** The image files a paste carries, by each item's own type, in order. */
export function clipboardImages(pasted?: Pasted | null): ImageFile[] {
  const images: ImageFile[] = [];
  for (const item of Array.from(pasted?.items ?? [])) {
    if (item.kind !== "file") continue;
    const mimeType = rasterImageType({ mimeType: item.type });
    const file = mimeType ? item.getAsFile?.() : null;
    if (mimeType && file) images.push({ file, mimeType });
  }
  return images;
}

/** The raster images among `files`, by type or else name, in order. */
export function imagesAmong(files: readonly File[]): ImageFile[] {
  const images: ImageFile[] = [];
  for (const file of files) {
    const mimeType = rasterImageType({ mimeType: file.type, path: file.name });
    if (mimeType) images.push({ file, mimeType });
  }
  return images;
}

/** Keeps each image on this device, in order. One that cannot be kept is left out and logged. */
export async function keepImages(images: readonly ImageFile[]): Promise<KeptAttachment[]> {
  const kept = await Promise.allSettled(
    images.map(({ file, mimeType }) => keepBlob({ blob: file, mimeType, fileName: file.name })),
  );
  return kept.flatMap((outcome, at) => {
    if (outcome.status === "fulfilled") return [outcome.value];
    console.error("[attachments] An image could not be kept", {
      fileName: images[at]?.file.name,
      error: outcome.reason,
    });
    return [];
  });
}
