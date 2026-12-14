/**
 * Browser-playable video and audio file classification and size limits for in-Stoa E2E media
 * previews.
 */

const MIB = 1024 * 1024;

/** Media files up to 20 MiB start decrypting automatically when opened. */
export const MEDIA_AUTO_LOAD_BYTES = 20 * MIB;
/** Media files up to 500 MiB can be decrypted into OPFS and played in Stoa. */
export const MEDIA_MAX_BYTES = 500 * MIB;
/** Cap when OPFS is unavailable and the browser must hold decrypted bytes in RAM. */
export const MEDIA_MEMORY_LIMIT_BYTES = 100 * MIB;
/** Exact multiple of the 64 KiB E2E sealed record size (32 records per request). */
export const MEDIA_CHUNK_BYTES = 2 * MIB;
/** Uses at most 2 of the Host's 4 concurrent download stream slots. */
export const MEDIA_CONCURRENCY = 2;

export type MediaKind = "video" | "audio";
export type MediaFileInfo = { kind: MediaKind; mimeType: string };

const VIDEO_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

const AUDIO_BY_EXT: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
};

const PLAYABLE_VIDEO_MIMES = new Set(Object.values(VIDEO_BY_EXT));
const PLAYABLE_AUDIO_MIMES = new Set([
  ...Object.values(AUDIO_BY_EXT),
  "audio/x-wav",
  "audio/x-m4a",
  "audio/x-flac",
  "audio/mp3",
]);

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Classifies a file as browser-playable video or audio by extension first (Hosts report generic
 * MIME types for many media extensions) and MIME type second.
 */
export function mediaFileInfo(file: { path: string; mimeType: string }): MediaFileInfo | null {
  const ext = extensionOf(file.path);
  if (ext in VIDEO_BY_EXT) return { kind: "video", mimeType: VIDEO_BY_EXT[ext] as string };
  if (ext in AUDIO_BY_EXT) return { kind: "audio", mimeType: AUDIO_BY_EXT[ext] as string };
  const mime = file.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (PLAYABLE_VIDEO_MIMES.has(mime)) return { kind: "video", mimeType: mime };
  if (PLAYABLE_AUDIO_MIMES.has(mime)) return { kind: "audio", mimeType: mime };
  return null;
}
