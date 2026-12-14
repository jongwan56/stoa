/**
 * Where an image or file attachment comes from: the path of a local image an answer names, a
 * file's name from its path, and the id a preview's bytes are kept under on this device.
 */

/** A Windows drive path, `C:\…` or `C:/…`. */
const DRIVE_PATH = /^[A-Z]:[/\\]/i;
/** A Windows drive path whose first separator is percent-encoded. */
const ENCODED_DRIVE_PATH = /^[A-Z]:%(?:5C|2F)/i;
/** A source the browser loads itself rather than a local file. */
const LOADABLE = /^(https?:|data:|blob:)/i;

/** `text` percent-decoded, or as it is when it is not valid percent-encoding. */
function percentDecoded(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A drive path with forward slashes; any other path as it is. */
const forwardSlashedDrive = (path: string) =>
  DRIVE_PATH.test(path) ? path.replaceAll("\\", "/") : path;

/**
 * The local path a `file://` URI names: a POSIX or drive path, or a UNC path for a URI with a
 * host. Anything else comes back as given.
 */
export function pathOfFileUri(uri: string): string {
  const scheme = "file://";
  if (!uri.startsWith(scheme)) return uri;
  const rest = uri.slice(scheme.length);
  const path = percentDecoded(rest);
  if (!rest.startsWith("/")) return `\\\\${path.replaceAll("/", "\\")}`;
  const afterSlash = path.slice(1);
  return path.startsWith("/") && DRIVE_PATH.test(afterSlash)
    ? forwardSlashedDrive(afterSlash)
    : path;
}

/**
 * The local path of an image source an answer names. Web, data and blob addresses stay as they
 * are; a Markdown href (`decodeHref`) or an encoded drive path is percent-decoded.
 */
export function localImagePath(source: string, { decodeHref = false } = {}): string {
  if (LOADABLE.test(source)) return source;
  if (source.startsWith("file://")) return pathOfFileUri(source);
  const decode = decodeHref || ENCODED_DRIVE_PATH.test(source);
  return forwardSlashedDrive(decode ? percentDecoded(source) : source);
}

/** The last segment of a POSIX or Windows path, or null for none. */
export function fileNameOfPath(path: string | null | undefined): string | null {
  const trimmed = path?.trim().replace(/[/\\]+$/, "");
  if (!trimmed) return null;
  const name = trimmed.split(/[/\\]/).pop()?.trim();
  return name || null;
}

/** FNV-1a (32-bit) of the texts joined by NUL, in base 36. */
function fingerprint(texts: readonly string[]): string {
  const prime = 0x01000193;
  let hash = 0x811c9dc5;
  texts.forEach((text, index) => {
    if (index > 0) hash = Math.imul(hash, prime);
    for (let at = 0; at < text.length; at += 1) hash = Math.imul(hash ^ text.charCodeAt(at), prime);
  });
  return (hash >>> 0).toString(36);
}

/** A whole number as text, or "" for none. */
const count = (value: number | null | undefined) => (Number.isFinite(value) ? String(value) : "");

/**
 * The id a file's preview is kept under on this device: the same file at the same revision keeps
 * the same id, so a preview kept before is found again. Earlier releases kept previews under
 * these ids, so the id's form and fingerprint stay as they are.
 */
export function previewAttachmentId(file: {
  mimeType: string;
  path?: string | null;
  /** The file's size on the Host. */
  size?: number | null;
  modifiedAt?: string | null;
  /** How many bytes the preview holds. */
  byteLength?: number | null;
  /** What else tells one revision of the file from another. */
  revision?: string | null;
}) {
  const size = count(file.size);
  const byteLength = count(file.byteLength);
  const identity = [
    file.mimeType,
    file.path?.trim() ?? "",
    size,
    file.modifiedAt?.trim() ?? "",
    byteLength,
  ];
  const revision = file.revision?.trim();
  if (revision) identity.push(revision);
  return `preview_${size || byteLength || "unknown"}_${fingerprint(identity)}`;
}
