import { mimeTypeOfPath } from "@stoa/agent-core/file-formats";

/** A file a person chose or dropped, read only when it is uploaded or kept. */
export interface ChosenFile {
  fileName: string;
  /** The browser's type, or else the one its name implies. */
  mimeType: string;
  size?: number;
  readBytes: () => Promise<Uint8Array>;
}

/** A browser `File` as a {@link ChosenFile}. */
export function chosenBrowserFile(file: File): ChosenFile {
  const { name, size, type } = file;
  return {
    fileName: name,
    mimeType: type ? type : mimeTypeOfPath(name),
    size,
    readBytes: () => file.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
  };
}
