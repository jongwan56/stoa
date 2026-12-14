/**
 * Previewable image file classification for same-machine Desktop `localPreviewV1` (matching the
 * extension allowlist in `apps/desktop/src-tauri/src/host_media.rs`). Remote previews continue to
 * rely on the Daemon's `image/*` MIME classification.
 */
const LOCAL_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "bmp",
  "ico",
  "heic",
  "heif",
  "tif",
  "tiff",
]);

export function isLocalPreviewImageFile(file: { path: string; mimeType: string }): boolean {
  if (file.mimeType.startsWith("image/")) return true;
  const name = file.path.split(/[\\/]/).at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return LOCAL_IMAGE_EXTENSIONS.has(ext);
}
