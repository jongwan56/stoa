import { type Accessor, signal } from "@stoa/view/reactive";
import {
  FileConflictError,
  FileDeletedError,
  type PaneFile,
  type PaneFileEvent,
} from "./file-access";
import { toErrorMessage } from "./request-error";
import { EDITABLE_SOURCE_BYTES } from "./source-budget";

/**
 * - `loading`: the file is being read for the first time;
 * - `failed`: that read failed, so there is nothing to edit;
 * - `clean`, `dirty`: the text matches what is on disk, or has edits not saved yet;
 * - `saving`: a save is under way;
 * - `conflict`: the file changed or went away on disk under unsaved edits, or a save found so;
 * - `error`: the Host refused the last save for another reason.
 */
export type EditStatus = "loading" | "failed" | "clean" | "dirty" | "saving" | "conflict" | "error";
export type LineBreak = "\n" | "\r\n" | "\r";

export interface EditState {
  status: EditStatus;
  /** The text in the editor. */
  content: string;
  /** The line break the file uses, which the editor's lines are joined with. */
  lineBreak: LineBreak;
  /** Edits differ from disk or a write is still outstanding. */
  modified: boolean;
  conflict: "changed" | "deleted" | null;
  error: string | null;
}

/** What the conflict band offers: overwriting only when there are edits to keep. */
export function conflictNotice(
  state: EditState,
): { kind: "deleted" } | { kind: "changed"; canOverwrite: boolean } | null {
  if (state.status !== "conflict" || !state.conflict) return null;
  return state.conflict === "deleted"
    ? { kind: "deleted" }
    : { kind: "changed", canOverwrite: state.modified };
}

const firstLineBreak = (text: string): LineBreak =>
  (/\r\n|\r|\n/.exec(text)?.[0] as LineBreak | undefined) ?? "\n";

/**
 * The text of a file being edited and how it stands against the disk. Edits stay in memory until
 * the user saves them explicitly. When the file changes on disk, an editor without edits takes the
 * new text; one with edits keeps them and reports a conflict, which `overwrite` resolves by
 * writing the edits over the disk and `reload` by taking the disk's text. A file removed on disk
 * is a conflict whose text stays open. Changes the Host reports during a save are looked at once
 * the save is done.
 */
export class FileEditor {
  private readonly current = signal<EditState>({
    status: "loading",
    content: "",
    lineBreak: "\n",
    modified: false,
    conflict: null,
    error: null,
  });
  readonly state: Accessor<EditState> = this.current;
  private readonly file: PaneFile;
  /** The text on disk as the editor last read or wrote it; unknown until the first read. */
  private disk: string | undefined;
  private unwatch: (() => void) | undefined;
  /** Counts reads, so a read overtaken by a newer one, a save or a removal is dropped. */
  private reads = 0;
  private saving: Promise<void> | null = null;
  /** The last disk change reported during a save. */
  private deferred: PaneFileEvent | undefined;
  private closed = false;

  constructor({ file }: { file: PaneFile }) {
    this.file = file;
  }

  /** Reads the file and starts following its changes on disk. */
  open() {
    if (this.closed || this.unwatch) return;
    this.unwatch = this.file.onChange((event) => this.diskChanged(event));
    void this.reload();
  }

  /** The user changed the text. */
  edit(content: string) {
    const state = this.current.peek();
    if (this.closed || this.disk === undefined || state.content === content) return;
    this.change({ content, error: null }, this.saving ? "saving" : undefined);
  }

  /** Saves edits that are waiting, or retries a save that failed. Returns whether the buffer is clean. */
  async save(): Promise<boolean> {
    if (this.saving) await this.saving;
    const { status } = this.current.peek();
    if (!this.closed && (status === "dirty" || status === "error")) await this.write(false);
    return !this.current.peek().modified;
  }

  /** Saves all pending edits (including edits made during an in-flight write) before closing. */
  async finishSaving(): Promise<boolean> {
    do {
      await this.save();
    } while (!this.closed && this.current.peek().status === "dirty");
    return !this.current.peek().modified;
  }

  /** Writes the edits over a file that changed on disk. */
  async overwrite() {
    if (this.current.peek().conflict === "changed") await this.write(true);
  }

  /** Reads the disk's text, replacing the editor's unless it is edited while reading. */
  async reload() {
    await this.readDisk(true);
  }

  /** Stops watching the file without flushing unsaved edits. */
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.unwatch?.();
  }

  private diskChanged(event: PaneFileEvent) {
    if (this.closed) return;
    if (this.saving) {
      this.deferred = event;
      return;
    }
    if (event.type === "deleted") {
      this.reads++;
      if (this.disk === undefined) this.change({ error: null }, "failed");
      else this.change({ conflict: "deleted", error: null });
    } else if (this.file.size > EDITABLE_SOURCE_BYTES && this.current.peek().modified) {
      this.reads++;
      this.change({ conflict: "changed", error: null });
    } else void this.readDisk(false);
  }

  private async readDisk(reload: boolean) {
    if (this.closed) return;
    const read = ++this.reads;
    const before = this.current.peek().content;
    try {
      const found = await this.file.textVersion();
      if (this.closed || read !== this.reads) return;
      const state = this.current.peek();
      // Edits are kept unless asked to reload and none came while reading. Edits over a disk
      // that still has the text they started from carry on; otherwise the disk moved under them.
      const replace = !state.modified || (reload && state.content === before);
      if (!replace && found.text !== this.disk) {
        this.change({ conflict: "changed", error: null });
        return;
      }
      found.adopt();
      this.disk = found.text;
      this.change({
        content: replace ? found.text : state.content,
        lineBreak: replace ? firstLineBreak(found.text) : state.lineBreak,
        conflict: null,
        error: null,
      });
    } catch (cause) {
      // Once the file was read, a failed later read leaves the editor as it is.
      if (this.closed || read !== this.reads || this.disk !== undefined) return;
      this.change({ error: toErrorMessage(cause) }, "failed");
    }
  }

  private async write(force: boolean) {
    if (this.closed || this.saving) return;
    this.saving = this.writeCurrent(force);
    try {
      await this.saving;
    } finally {
      this.saving = null;
      const event = this.deferred;
      this.deferred = undefined;
      if (event) this.diskChanged(event);
    }
  }

  private async writeCurrent(force: boolean) {
    const { content } = this.current.peek();
    this.reads++;
    this.change({ conflict: null, error: null }, "saving");
    try {
      await this.file.saveText(content, { force });
      this.disk = content;
      if (!this.closed) this.change({});
    } catch (cause) {
      if (this.closed) return;
      if (cause instanceof FileDeletedError) this.change({ conflict: "deleted" });
      else if (cause instanceof FileConflictError) this.change({ conflict: "changed" });
      else this.change({ error: toErrorMessage(cause) }, "error");
    }
  }

  /** Applies `patch`; the status follows from it unless given. */
  private change(patch: Partial<EditState>, status?: EditStatus) {
    const next = { ...this.current.peek(), ...patch };
    // Undoing to the old disk text still needs a write if the Host accepts the pending save.
    next.modified = status === "saving" || (this.disk !== undefined && next.content !== this.disk);
    next.status = status ?? (next.conflict ? "conflict" : next.modified ? "dirty" : "clean");
    this.current.set(next);
  }
}
