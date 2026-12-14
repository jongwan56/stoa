import { text } from "@/i18n/text";
import type { Projection } from "../model";
import {
  type DiscardFiles,
  saveClosingFiles,
  type UnwrittenFile,
  unsavedClosingFiles,
  unwrittenFileKey,
} from "./work-pane-close-guard";
import {
  type CloseCommand,
  closingPanes,
  currentCloseItem,
  runningWorkToClose,
} from "./workspace-commands";

export type UnsavedCloseChoice = "save" | "discard" | "cancel";

/** Checks the current item before sending, and again if its mutation waits or retries. */
export async function prepareWorkspaceClose(input: {
  command: CloseCommand;
  projection(): Projection | null;
  confirm(work: readonly string[]): Promise<boolean>;
  confirmUnsaved(files: readonly UnwrittenFile[]): Promise<UnsavedCloseChoice>;
  discard: DiscardFiles;
  saveFailed(files: readonly UnwrittenFile[]): void;
}) {
  const approved = new Set<string>();
  const handledFiles = new Set<string>();
  const keyOf = ({ paneId, label }: { paneId: string; label: string }) =>
    JSON.stringify([paneId, label]);
  let discarded = false;
  for (;;) {
    const projection = input.projection();
    if (!projection) return;
    const item = currentCloseItem(input.command, projection);
    if (!item) return;
    const running = runningWorkToClose(input.command, projection);
    if (running.some((work) => !approved.has(keyOf(work)))) {
      if (!(await input.confirm(running.map(({ label }) => label)))) return;
      for (const work of running) approved.add(keyOf(work));
      continue;
    }
    const panes = closingPanes(input.command, projection);
    const workPanes = panes.filter((pane) => pane.content.type === "work");
    if (workPanes.length) {
      const unsaved = await unsavedClosingFiles(workPanes, input.discard, handledFiles);
      if (unsaved.discarded) discarded = true;
      if (unsaved.pending.length) {
        const choice = await input.confirmUnsaved(unsaved.pending);
        if (choice === "cancel") return;
        if (choice === "discard") {
          discarded = true;
          for (const file of unsaved.pending) handledFiles.add(unwrittenFileKey(file));
          continue;
        }
        const failed = await saveClosingFiles(unsaved.pending);
        if (failed.length) {
          input.saveFailed(failed);
          return;
        }
        for (const file of unsaved.pending) handledFiles.add(unwrittenFileKey(file));
        continue;
      }
    }
    const preparedPanes = new Set(panes.map(({ id }) => id));
    return {
      item,
      projection,
      undoable: !approved.size && !discarded,
      validate(state: Projection) {
        if (
          closingPanes(input.command, state).some(({ id }) => !preparedPanes.has(id)) ||
          runningWorkToClose(input.command, state).some((work) => !approved.has(keyOf(work)))
        )
          throw new Error(text("workspaces.close.workChanged"));
      },
    };
  }
}
