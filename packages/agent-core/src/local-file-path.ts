export function isAbsolutePath(path: string): boolean {
  if (path[0] === "/") return true;
  if (path[0] === "\\") return path[1] === "\\";
  return /^[a-z]:[/\\]/i.test(path);
}

/** Whether `path` starts from the Host user's home directory (`~`, `~/...`, `~\...`). */
export function isHomePath(path: string): boolean {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\");
}

/** Whether `path` locates itself on the Host without a workspace folder (absolute or under `~`). */
export function isRootedHostPath(path: string): boolean {
  return isAbsolutePath(path) || isHomePath(path);
}

export function parentExplorerPath(path: string): string {
  const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  return parent || ".";
}

function trimRootSlashes(root: string): string {
  const trimmed = root.trim();
  if (!trimmed) return "";
  if (/^\/+$/.test(trimmed)) return "/";
  if (/^[a-z]:[/\\]+$/i.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.replace(/[/\\]+$/, "");
}

/** An explorer entry (a path from the workspace, `.` for the workspace) as a whole Host path, in
 * the separators the workspace path uses. An entry already rooted on the Host stays as it is. */
export function absoluteEntryPath({
  workspaceRoot,
  entryPath,
}: {
  workspaceRoot: string;
  entryPath: string;
}): string {
  const target = entryPath.trim();
  const root = trimRootSlashes(workspaceRoot);
  if (!root || isRootedHostPath(target)) return target;
  if (!target || target === ".") return root;

  const relative = target.replace(/^[/\\]+|[/\\]+$/g, "");
  if (!relative) return root;
  const delimiter = root.includes("\\") ? "\\" : "/";
  const joined = relative.replace(/[/\\]+/g, () => delimiter);
  return root.endsWith(delimiter) ? `${root}${joined}` : `${root}${delimiter}${joined}`;
}

export function isWithinExplorerDirectory(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}
