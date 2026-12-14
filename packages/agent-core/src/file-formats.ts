/**
 * What kind of file an attachment is. The raster images below are sent to the agent as images;
 * anything else, SVG included, is a file the Composer uploads as it is.
 */

/** Each raster image type, by the extensions (lowercase, without the dot) that name it. */
const RASTER_TYPES: Readonly<Record<string, readonly string[]>> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/bmp": ["bmp"],
  "image/heic": ["heic"],
  "image/heif": ["heif"],
  "image/avif": ["avif"],
  "image/tiff": ["tif", "tiff"],
};

const rasterTypes = new Set(Object.keys(RASTER_TYPES));
const typeByExtension = new Map(
  Object.entries(RASTER_TYPES).flatMap(([type, extensions]) =>
    extensions.map((extension) => [extension, type] as const),
  ),
);

/** The largest file the Composer uploads. */
export const UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;

/** The extension of a path or address, lowercase without the dot; "" for none. */
function extensionOf(path: string): string {
  const name = path.split(/[?#]/, 1)[0] ?? "";
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** A file's extension as a type to show beside its name (`PDF`), or null without one. */
export function fileTypeLabel(path: string): string | null {
  return extensionOf(path).toUpperCase() || null;
}

/**
 * The raster image type of a file, or null when it is not one. A MIME type given decides (its
 * parameters ignored, `image/jpg` read as JPEG); the path's extension decides only without one.
 */
export function rasterImageType(file: {
  mimeType?: string | null;
  path?: string | null;
}): string | null {
  const given = file.mimeType?.trim();
  if (!given) return file.path ? (typeByExtension.get(extensionOf(file.path)) ?? null) : null;
  const named = given.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const type = named === "image/jpg" ? "image/jpeg" : named;
  return rasterTypes.has(type) ? type : null;
}

/** The type a file goes up as when the browser names none: its raster type, else plain bytes. */
export function mimeTypeOfPath(path: string): string {
  return rasterImageType({ path }) ?? "application/octet-stream";
}

/** Whether a browser `File` is a raster image, by its type or else its name. */
export function isImageFile(file: Pick<File, "name" | "type">): boolean {
  return rasterImageType({ mimeType: file.type, path: file.name }) !== null;
}

/** A byte count for a person to read: bytes, then KB and MB to one decimal (base 1024). */
export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}
