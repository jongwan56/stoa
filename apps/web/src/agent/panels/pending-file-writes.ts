/** Unsaved editor changes, indexed by Pane address. */
type PaneAddress = { serverId: string; workspaceId: string; tabId: string };
export interface UnsavedFileWrites {
  path: string;
  save(): Promise<boolean>;
}

const unsaved = new Map<string, UnsavedFileWrites>();
const keyOf = ({ serverId, workspaceId, tabId }: PaneAddress) =>
  JSON.stringify([serverId.trim(), workspaceId.trim(), tabId]);

export function unsavedFileWrites(address: PaneAddress): UnsavedFileWrites | undefined {
  return unsaved.get(keyOf(address));
}

export function markUnsavedFileWrites(address: PaneAddress, editor: UnsavedFileWrites): () => void {
  const key = keyOf(address);
  unsaved.set(key, editor);
  return () => {
    if (unsaved.get(key) === editor) unsaved.delete(key);
  };
}
