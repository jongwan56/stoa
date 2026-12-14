import { signal } from "@stoa/view/reactive";
import { text } from "./i18n/text";

/** Opens Host files with this computer's apps. Only the Desktop app provides one, and Panes use
 * it only when their Host is this computer. */
export interface LocalFileOpener {
  /** The file manager's name, as the Host's "reveal" menu shows it. */
  label: string;
  /** Opens with the default app; files that would run code are revealed instead. */
  open(path: string): Promise<"opened" | "revealed">;
  reveal(path: string): Promise<void>;
}

let opener: LocalFileOpener | null = null;
const localServers = new Set<string>();
/** Counts changes, so views reading the opener or the local Hosts follow them. */
const revision = signal(0);
const changed = () => revision.update((count) => count + 1);

export function setLocalFileOpener(value: LocalFileOpener | null) {
  opener = value;
  changed();
}

/** Marks a Pane's the Host server as running on this computer's Host. */
export function setLocalServer(serverId: string, local: boolean) {
  if (local === localServers.has(serverId)) return;
  if (local) localServers.add(serverId);
  else localServers.delete(serverId);
  changed();
}

/** The opener the Desktop app gave, if any; read in a view, it is followed reactively. */
export function localFileOpener(): LocalFileOpener | null {
  revision();
  return opener;
}

/** Whether the Host `serverId` is this computer and its files can be opened here; followed
 * reactively. */
export function isLocalServer(serverId: string): boolean {
  revision();
  return opener !== null && localServers.has(serverId);
}

/** The name of this computer's file manager, when the Host `serverId` is this computer and the
 * Desktop app gives one; followed reactively. */
export function localFileManagerName(serverId: string): string | undefined {
  return isLocalServer(serverId) ? localFileOpener()?.label : undefined;
}

function fileManager(): LocalFileOpener {
  if (!opener) throw new Error(text("common.errors.cannotOpenOnDevice"));
  return opener;
}

/** Shows the file or folder `path` selected in its folder in this computer's file manager. */
export async function revealInFileManager(path: string) {
  await fileManager().reveal(path);
}

/** Opens the folder `path` in this computer's file manager. */
export async function openInFileManager(path: string) {
  await fileManager().open(path);
}
