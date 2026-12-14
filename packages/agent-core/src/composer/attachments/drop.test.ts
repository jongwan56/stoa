import { File as ByteReadableFile } from "node:buffer";
import { imagesAmong } from "@stoa/agent-core/utils/image-attachments-from-files";
import { afterEach, expect, test, vi } from "vitest";
import { droppedItemsToSelectedFiles } from "./drop";

afterEach(() => vi.unstubAllGlobals());

test("a mixed browser drop sends each file through the intended attachment route", async () => {
  vi.stubGlobal("File", ByteReadableFile);
  const report = new File(["Status: Ready"], "status.txt", { type: "text/plain" });
  const image = new File([Uint8Array.of(7, 5, 3)], "chart.PNG");
  const svg = new File(["<svg/>"], "mark.svg", { type: "image/svg+xml" });
  const files = [image, report, svg];
  const uploads = droppedItemsToSelectedFiles(files.map((file) => ({ kind: "web-file", file })));
  expect(uploads.map(({ fileName, mimeType }) => [fileName, mimeType])).toEqual([
    ["status.txt", "text/plain"],
    ["mark.svg", "image/svg+xml"],
  ]);
  expect(new TextDecoder().decode(await uploads[0]?.readBytes())).toBe("Status: Ready");
  expect(imagesAmong(files)).toEqual([{ file: image, mimeType: "image/png" }]);
});
