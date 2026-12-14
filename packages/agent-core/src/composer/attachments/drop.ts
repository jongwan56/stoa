import { type ChosenFile, chosenBrowserFile } from "@stoa/agent-core/attachments/selected-file";
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import type { WorkspaceFileDrag } from "@stoa/agent-core/attachments/workspace-file-drag";
import { isImageFile } from "@stoa/agent-core/file-formats";

export type DroppedItem = { kind: "web-file"; file: File };
export type FileDropSink = {
  onFiles?(images: KeptAttachment[]): void;
  onGenericFiles?(entries: DroppedItem[]): void;
  onWorkspaceFile?(file: WorkspaceFileDrag): void;
};

export function droppedItemsToSelectedFiles(items: DroppedItem[]): ChosenFile[] {
  return items
    .map(({ file }) => file)
    .filter((file) => !isImageFile(file))
    .map(chosenBrowserFile);
}
