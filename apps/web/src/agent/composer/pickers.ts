/**
 * The attachment menu's choosers: the system's file chooser, opened through a hidden file input.
 * One chooser of each kind is open at a time; asking again while it is open gives nothing.
 */
import { type ChosenFile, chosenBrowserFile } from "@stoa/agent-core/attachments/selected-file";
import { type PickedImage, pickedImageFiles } from "@stoa/agent-core/hooks/image-attachment-picker";

/** How long the hidden input stays on the page, so a chooser that answers late still delivers. */
const INPUT_KEPT_MS = 60_000;

/** The files chosen, several allowed, or null once the chooser is dismissed. */
function openChooser(accept?: string): Promise<File[] | null> {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  if (accept) input.accept = accept;
  input.hidden = true;
  const chosen = new Promise<File[] | null>((settle) => {
    input.onchange = () => settle(input.files?.length ? Array.from(input.files) : null);
    input.oncancel = () => settle(null);
  });
  document.body.appendChild(input);
  input.click();
  setTimeout(() => input.remove(), INPUT_KEPT_MS);
  return chosen;
}

/** Runs `pick` unless the last one is still open, when it gives null. */
function oneAtATime<T>(pick: () => Promise<T | null>): () => Promise<T | null> {
  let open = false;
  return async () => {
    if (open) return null;
    open = true;
    try {
      return await pick();
    } finally {
      open = false;
    }
  };
}

/** Files of any kind for the Composer to upload. A chooser that fails throws. */
export const pickFiles = oneAtATime(async (): Promise<ChosenFile[] | null> => {
  try {
    const chosen = await openChooser();
    return chosen ? chosen.map(chosenBrowserFile) : null;
  } catch (error) {
    console.error("[pickers] The file chooser failed", error);
    throw error;
  }
});

/**
 * Images for the Composer to attach. Only images may be chosen: a choice holding anything else
 * attaches nothing.
 */
export const pickImages = oneAtATime(async (): Promise<PickedImage[] | null> => {
  try {
    const chosen = await openChooser("image/*");
    if (!chosen) return null;
    const other = chosen.find((file) => !file.type.startsWith("image/"));
    if (other) throw new Error(`Unsupported file type: ${other.type}. Only images are supported.`);
    return pickedImageFiles(chosen);
  } catch (error) {
    console.error("[pickers] The image chooser gave nothing to attach", error);
    return null;
  }
});
