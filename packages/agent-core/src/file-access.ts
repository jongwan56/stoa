import { type Accessor, onCleanup, signal } from "@stoa/view/reactive";
import { toErrorMessage } from "./request-error";

/**
 * What a file Pane reads and writes: one file of a Host's workspace, its facts as last seen, its
 * contents on request, and word when something else changes or removes it on disk.
 */

/** Something else changed the file on disk, or removed it. */
export type PaneFileEvent = { type: "changed" | "deleted" };

/** `force` writes over a version on disk the Pane has not read. */
export type PaneFileWriteOptions = { force?: boolean };

/**
 * A file shown by a Pane. Its size, modification time and type are the latest the Host reported;
 * read inside an effect or derived value, they are read again when the Host reports new ones.
 */
export type PaneFile = Readonly<{
  /** The file's absolute path on the Host. */
  path: string;
  name: string;
  /** The suffix after the name's last dot, in lower case; empty without one. */
  extension: string;
  size: number;
  modifiedAt: string;
  mimeType: string;
}> & {
  text(): Promise<string>;
  /** The text on disk, and `adopt` to take that version as the one later saves replace. */
  textVersion(): Promise<{ text: string; adopt(): void }>;
  bytes(): Promise<Uint8Array>;
  /** An address the browser can load the file's bytes from, kept while the version stays. */
  previewUrl(): Promise<string>;
  saveText(text: string, options?: PaneFileWriteOptions): Promise<void>;
  saveBytes(bytes: Uint8Array, options?: PaneFileWriteOptions): Promise<void>;
  /** Calls `listener` for each change made by someone else; returns the function that stops. */
  onChange(listener: (event: PaneFileEvent) => void): () => void;
};

/** A save was refused: the file on disk is no longer the version the Pane read. */
export class FileConflictError extends Error {
  override name = "FileConflictError";
  constructor(message?: string) {
    super(message ?? "The file changed on disk.");
  }
}

/** The file is gone from disk. */
export class FileDeletedError extends Error {
  override name = "FileDeletedError";
  constructor(message?: string) {
    super(message ?? "The file was deleted.");
  }
}

/** A file of the workspace and, optionally, the lines to show. */
export interface PaneFileLocation {
  path: string;
  lineStart?: number | undefined;
  lineEnd?: number | undefined;
}

export type FileReading<T> =
  | { status: "loading" }
  | { status: "failed"; error: Error }
  | { status: "ready"; value: T };

const asError = (cause: unknown) =>
  cause instanceof Error ? cause : new Error(toErrorMessage(cause));

/**
 * What `read` gives for `file`, read now and again each time the file changes on disk, while the
 * current scope lives. The last result stays until a newer read settles; a read overtaken by a
 * newer one is dropped. Once the file is deleted it reads as a {@link FileDeletedError}.
 */
export function followFile<T>(
  file: PaneFile,
  read: (file: PaneFile) => Promise<T>,
): Accessor<FileReading<T>> {
  const reading = signal<FileReading<T>>({ status: "loading" });
  let latest = 0;
  const load = () => {
    const attempt = ++latest;
    read(file).then(
      (value) => {
        if (attempt === latest) reading.set({ status: "ready", value });
      },
      (cause: unknown) => {
        if (attempt === latest) reading.set({ status: "failed", error: asError(cause) });
      },
    );
  };
  const stop = file.onChange((event) => {
    if (event.type === "changed") return load();
    latest++;
    reading.set({ status: "failed", error: new FileDeletedError() });
  });
  onCleanup(() => {
    latest++;
    stop();
  });
  load();
  return reading;
}
