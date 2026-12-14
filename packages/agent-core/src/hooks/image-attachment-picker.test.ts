import { expect, test } from "vitest";
import { pickedImageFiles } from "./image-attachment-picker";

test("a chosen image is kept as it is, under its own type and name", () => {
  const photo = new File(["heic"], "IMG_0042.HEIC", { type: "image/heic" });
  expect(pickedImageFiles([photo])).toEqual([
    { blob: photo, mimeType: "image/heic", fileName: "IMG_0042.HEIC" },
  ]);
});

test("a choice with any file that is not an image is refused as a whole, naming that file", () => {
  const chart = new File(["png"], "chart.png", { type: "image/png" });
  const notes = new File(["text"], "notes.txt", { type: "text/plain" });
  expect(() => pickedImageFiles([chart, notes])).toThrow("notes.txt");
});
