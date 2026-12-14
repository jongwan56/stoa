import type { Pane } from "../generated/v3-server-message.schema";

export interface UnwrittenFile {
  paneId: string;
  path: string;
}

export type DiscardFiles = readonly UnwrittenFile[] | "all";

export const unwrittenFileKey = ({ paneId, path }: UnwrittenFile) => JSON.stringify([paneId, path]);

/** Lists unsaved files in `panes` that still need a decision, noting whether any were discarded. */
export async function unsavedClosingFiles(
  panes: readonly Pane[],
  discard: DiscardFiles,
  handled: ReadonlySet<string>,
) {
  const { unsavedWorkPane } = await import("@/agent");
  const pending: UnwrittenFile[] = [];
  let discarded = false;
  for (const pane of panes) {
    const editor = unsavedWorkPane(pane.id);
    if (!editor) continue;
    const file: UnwrittenFile = { paneId: pane.id, path: editor.path };
    if (handled.has(unwrittenFileKey(file))) continue;
    if (
      discard === "all" ||
      discard.some(({ paneId, path }) => paneId === file.paneId && path === file.path)
    ) {
      discarded = true;
      continue;
    }
    pending.push(file);
  }
  return { pending, discarded };
}

/** Saves the named unsaved files and returns any that could not be written. */
export async function saveClosingFiles(files: readonly UnwrittenFile[]) {
  const { unsavedWorkPane } = await import("@/agent");
  const results = await Promise.all(
    files.map(async (file): Promise<UnwrittenFile | null> => {
      const editor = unsavedWorkPane(file.paneId);
      if (!editor) return null;
      try {
        if (await editor.save()) return null;
      } catch {
        // A close still needs a decision when the Host could not save this file.
      }
      return file;
    }),
  );
  return results.filter((file) => file !== null);
}
