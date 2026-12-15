import { type FileLocation, hostFileRead, tidyFileLocation } from "./host-file-location";
import { type InlinePathTarget, normalizeInlinePathTarget } from "./path-links";
import { type FindPaths, findNestedFile } from "./path-resolution";

/** The Host's folder listing, which tells a folder from a file. */
interface FolderLister {
  listDirectory(root: string, path: string): Promise<unknown>;
}

/** What a path opens as: a file, or a folder (workspace-relative or rooted on the Host). */
export type PathKind = { kind: "file" } | { kind: "directory"; directoryPath: string };

/**
 * What a path split into `directory` and `file` opens as. Without a file it is a folder. A path
 * named without a line is listed on the Host first, since a folder name can look like a file name;
 * it is a file unless the listing works.
 */
export async function pathKind({
  file,
  directory,
  lineStart,
  workspaceRoot,
  client,
}: {
  file?: string;
  directory: string;
  lineStart?: number;
  workspaceRoot: string;
  client: FolderLister | null;
}): Promise<PathKind> {
  if (!file) return { kind: "directory", directoryPath: directory };
  if (lineStart !== undefined || !client) return { kind: "file" };
  const probe = hostFileRead(file, workspaceRoot);
  if (!probe) return { kind: "file" };
  try {
    await client.listDirectory(probe.cwd, probe.path);
    return { kind: "directory", directoryPath: file };
  } catch {
    return { kind: "file" };
  }
}

/**
 * Opens the paths a conversation or document names, for the workspace at `workspaceRoot`: files
 * in a file Pane and folders in the explorer. With `searchNested`, a relative file the workspace
 * does not hold where written may be found deeper in it (`findNestedFile`). A path pressed later,
 * and `cancel`, drop one still being resolved.
 */
export function inlinePathOpener({
  workspaceRoot,
  client,
  searchNested,
  openFile,
  openDirectory,
}: {
  workspaceRoot: string;
  client: (FolderLister & { getDirectorySuggestions: FindPaths }) | null;
  searchNested?: boolean;
  openFile(location: FileLocation): void;
  openDirectory(path: string): void;
}) {
  let latest = 0;
  return {
    async open(target: InlinePathTarget, exact = false) {
      const press = ++latest;
      const split = normalizeInlinePathTarget(target.path, workspaceRoot);
      if (!split) return;

      const kind = await pathKind({ ...split, workspaceRoot, client, lineStart: target.lineStart });
      if (press !== latest) return;
      if (kind.kind === "directory") return openDirectory(kind.directoryPath);

      let { file } = split;
      let chosen = target;
      if (file && client && searchNested && !exact) {
        chosen = await findNestedFile({
          target,
          workspaceRoot,
          find: (request) => client.getDirectorySuggestions(request),
        }).catch((error: unknown) => {
          if (press === latest) throw error;
          return target;
        });
        if (press !== latest) return;
        if (chosen.path !== target.path)
          file = normalizeInlinePathTarget(chosen.path, workspaceRoot)?.file;
      }
      if (!file) return;
      const location = tidyFileLocation({
        path: file,
        lineStart: chosen.lineStart,
        lineEnd: chosen.lineEnd,
      });
      if (location) openFile(location);
    },
    cancel() {
      latest++;
    },
  };
}
