import { isAbsolutePath, isRootedHostPath } from "@stoa/agent-core/local-file-path";
import { normalizeHostFilePath } from "./host-file-location";

const hostedImage = /^(?:https?|data|blob):/i;
const drive = /^[A-Z]:\//i;

function decodeAddress(address: string) {
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}

function parentOf(path: string) {
  if (path === "/" || path === "~" || (drive.test(path) && path.length === 3)) return path;
  const parent = path.replace(/\/+$/, "");
  const boundary = parent.lastIndexOf("/");
  if (boundary < 0) return null;
  if (!boundary) return "/";
  const directory = parent.slice(0, boundary);
  return /^[A-Z]:$/i.test(directory) ? `${directory}/` : directory;
}

export function resolveMarkdownFileDirectory({
  markdownPath,
  workspaceRoot,
}: {
  markdownPath: string;
  workspaceRoot?: string;
}) {
  const path = markdownPath.trim();
  if (!path) return null;
  const root = workspaceRoot?.trim();
  const document =
    normalizeHostFilePath(path, true) ??
    (root && isRootedHostPath(root)
      ? normalizeHostFilePath(`${root.replace(/[\\/]+$/, "")}/${path}`, true)
      : null);
  return document ? parentOf(document) : null;
}

function imageFilePath(address: string) {
  if (!address.startsWith("file://")) {
    const path = decodeAddress(address);
    return /^[A-Z]:[\\/]/i.test(path) ? path.replaceAll("\\", "/") : path;
  }
  const uri = address.slice(7);
  if (!uri) return "";
  const decoded = decodeAddress(uri);
  if (!uri.startsWith("/")) return `\\\\${decoded.replaceAll("/", "\\")}`;
  if (/^\/[A-Z]:[\\/]/i.test(decoded)) return decoded.slice(1).replaceAll("\\", "/");
  return decoded;
}

export function resolveMarkdownPreviewImageSource({
  source,
  markdownPath,
  workspaceRoot,
}: {
  source: string;
  markdownPath: string;
  workspaceRoot?: string;
}) {
  const url = source.trim();
  if (!url) return null;
  if (hostedImage.test(url)) return url;

  // Strip fragments before decoding so an encoded # or ? stays in the filename.
  const path = imageFilePath(url.split(/[?#]/, 1)[0] ?? "");
  if (!path) return null;
  if (isAbsolutePath(path) || /^~(?:$|[\\/])/.test(path)) return path;
  const directory = markdownPath.trim()
    ? resolveMarkdownFileDirectory({ markdownPath, workspaceRoot })
    : workspaceRoot;
  return directory ? normalizeHostFilePath(`${directory.replace(/\/+$/, "")}/${path}`, true) : path;
}
