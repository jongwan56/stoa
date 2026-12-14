import { rasterImageType } from "@stoa/agent-core/file-formats";

/** An image a person chose from the attachment menu, ready to keep on this device. */
export interface PickedImage {
  blob: Blob;
  mimeType: string;
  fileName: string;
}

/** The chosen files as images. Any file that is not a raster image refuses the whole choice. */
export function pickedImageFiles(files: readonly File[]): PickedImage[] {
  const picked: PickedImage[] = [];
  for (const file of files) {
    const mimeType = rasterImageType({ mimeType: file.type, path: file.name });
    if (!mimeType) throw new Error(`Unsupported image type for '${file.name}'.`);
    picked.push({ blob: file, mimeType, fileName: file.name });
  }
  return picked;
}
