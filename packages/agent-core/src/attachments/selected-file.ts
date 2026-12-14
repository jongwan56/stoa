import { mimeTypeOfPath } from "@stoa/agent-core/file-formats";

/** A file a person chose or dropped, read only when it is uploaded or kept. */
export interface ChosenFile {
  fileName: string;
  /** The browser's type, or else the one its name implies. */
  mimeType: string;
  blob: Blob;
}

/** A browser `File` as a {@link ChosenFile}. */
export function chosenBrowserFile(file: File): ChosenFile {
  const { name, type } = file;
  return {
    fileName: name,
    mimeType: type ? type : mimeTypeOfPath(name),
    blob: file,
  };
}
