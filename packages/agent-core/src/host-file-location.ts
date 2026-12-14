import { isAbsolutePath, isHomePath, isRootedHostPath } from "@stoa/agent-core/local-file-path";

/** A file on the Host and, when one is named, the lines a file Pane shows first. */
export interface FileLocation {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

/** A Host path both ways: whole, and from the workspace when it lies inside it. */
export interface WorkspacePath {
  absolutePath: string;
  relativePath: string | null;
}

/** What a Host file read needs: the folder the read is scoped to and the path within it. */
export interface HostFileRead {
  cwd: string;
  path: string;
}

const slashes = (path: string) => path.trim().replaceAll("\\", "/");
const drive = /^[A-Z]:\//i;

function positiveLine(value?: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined;
}

/**
 * `location` with forward slashes and only the lines that make sense: a last line comes with a
 * first one and not before it. Null when there is no path.
 */
export function tidyFileLocation(location?: FileLocation | null): FileLocation | null {
  const path = location ? slashes(location.path) : "";
  if (!path) return null;
  const first = positiveLine(location?.lineStart);
  if (first === undefined) return { path };
  const last = positiveLine(location?.lineEnd);
  return last !== undefined && last >= first
    ? { path, lineStart: first, lineEnd: last }
    : { path, lineStart: first };
}

/**
 * The names under `rest` once `.` and `..` are applied. Null when `..` would climb above the start
 * and `stayInside` forbids it; otherwise climbing stops at the start.
 */
function walk(rest: string, stayInside: boolean): string[] | null {
  const names: string[] = [];
  for (const name of rest.split("/")) {
    if (name === "" || name === ".") continue;
    if (name !== "..") names.push(name);
    else if (names.length > 0) names.pop();
    else if (stayInside) return null;
  }
  return names;
}

/**
 * An absolute Host path in one spelling: forward slashes, `.` and `..` applied, no trailing slash.
 * Drive letters (`C:/`), network shares (`//`) and, with `allowHome`, `~` / `~/` count as rooted.
 * Null for a relative path.
 */
export function normalizeHostFilePath(path: string, allowHome = false): string | null {
  const value = path.replaceAll("\\", "/");
  if (allowHome && value === "~") return "~";
  let start = drive.exec(value)?.[0];
  if (start === undefined && allowHome && value.startsWith("~/")) start = "~/";
  if (start === undefined && value.startsWith("//")) start = "//";
  if (start === undefined && value.startsWith("/")) start = "/";
  if (start === undefined) return null;
  const names = walk(value.slice(start.length), false) ?? [];
  if (start === "~/" && names.length === 0) return "~";
  if (start === "//" && names.length === 0) return "/";
  return start + names.join("/");
}

/** Windows paths compare without case; others exactly. */
function comparable(path: string, root: string): [string, string] {
  if (!drive.test(path) && !drive.test(root)) return [path, root];
  return [path.toLowerCase(), root.toLowerCase()];
}

const withSlash = (folder: string) => (folder.endsWith("/") ? folder : `${folder}/`);

/** Whether `path` names the workspace folder itself. */
export function isWorkspaceRoot(path: string, workspaceRoot: string): boolean {
  const target = normalizeHostFilePath(slashes(path), true);
  const root = normalizeHostFilePath(slashes(workspaceRoot), true);
  if (target === null || root === null) return false;
  const [a, b] = comparable(target, root);
  return a === b;
}

/**
 * Where `path` lies for the workspace at `workspaceRoot`: a relative path is read from the
 * workspace and may not climb out of it; a rooted path keeps its place and has a relative form
 * only inside the workspace. Null for the workspace itself, home paths against an absolute
 * workspace, and paths that climb out.
 */
export function placeInWorkspace(path: string, workspaceRoot: string): WorkspacePath | null {
  const value = slashes(path);
  const root = normalizeHostFilePath(slashes(workspaceRoot), true);
  if (!value || !root) return null;
  const homeRoot = isHomePath(root);
  if (!homeRoot && isHomePath(value)) return null;
  const folder = withSlash(root);
  const rooted = normalizeHostFilePath(value, homeRoot);
  if (rooted === null) {
    const inside = walk(value, true)?.join("/");
    return inside ? { absolutePath: folder + inside, relativePath: inside } : null;
  }
  const [target, base] = comparable(rooted, root);
  if (target === base) return null;
  const relativePath = target.startsWith(withSlash(base)) ? rooted.slice(folder.length) : null;
  return { absolutePath: rooted, relativePath };
}

/**
 * How the Host reads `path` for a preview: a relative path and one inside the workspace are read
 * within the workspace (which must be rooted on the Host), a home path within `~`, and any other
 * absolute path within its own filesystem root, drive or network share. Null when nothing can
 * scope it.
 */
export function hostFileRead(path: string, workspaceRoot?: string): HostFileRead | null {
  const target = path.trim();
  if (!target) return null;
  if (isHomePath(target)) return { cwd: "~", path: target };

  const root = workspaceRoot?.trim();
  const workspace = root && isRootedHostPath(root) ? root : undefined;
  if (!isAbsolutePath(target)) return workspace ? { cwd: workspace, path: target } : null;
  if (
    workspace &&
    (isWorkspaceRoot(target, workspace) ||
      placeInWorkspace(target, workspace)?.relativePath != null)
  )
    return { cwd: workspace, path: target };

  if (target.startsWith("/")) return { cwd: "/", path: target };
  const letter = /^([A-Z]:)[\\/]/i.exec(target)?.[1];
  if (letter) return { cwd: `${letter}/`, path: target };
  const share = /^(\\\\[^\\]+\\[^\\]+)/.exec(target)?.[1];
  return share ? { cwd: share, path: target } : null;
}

/**
 * Where a file explorer Pane opens for `path` from `workspaceRoot`: a folder inside the workspace
 * opens the workspace's explorer expanded to it, while a folder outside opens an explorer rooted
 * at that folder itself.
 */
export function explorerLocation(
  workspaceRoot: string,
  path?: string,
): { cwd: string; path?: string } {
  const root = workspaceRoot.trim();
  const target = path?.trim();
  if (!target || target === ".") return { cwd: root, ...(target ? { path: target } : {}) };
  if (!isRootedHostPath(target)) return { cwd: root, path: target };
  if (root && isRootedHostPath(root)) {
    if (isWorkspaceRoot(target, root)) return { cwd: root, path: "." };
    const inside = placeInWorkspace(target, root);
    if (inside?.relativePath != null) return { cwd: root, path: inside.relativePath };
  }
  return { cwd: normalizeHostFilePath(slashes(target), true) ?? target };
}
