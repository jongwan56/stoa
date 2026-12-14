import {
  fileSizeLabel,
  fileTypeLabel,
  isImageFile,
  mimeTypeOfPath,
  rasterImageType,
} from "@stoa/agent-core/file-formats";
import { expect, test } from "vitest";

const RASTER_EXTENSIONS = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  tif: "image/tiff",
  tiff: "image/tiff",
};

test.each(Object.entries(RASTER_EXTENSIONS))(
  "a .%s file is an image of type %s",
  (extension, type) => {
    expect(rasterImageType({ path: `/shots/Capture.${extension.toUpperCase()}` })).toBe(type);
    expect(mimeTypeOfPath(`capture.${extension}`)).toBe(type);
  },
);

test("an SVG is a file to upload, not an image to send", () => {
  expect(rasterImageType({ mimeType: "image/svg+xml" })).toBeNull();
  expect(isImageFile(new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }))).toBe(false);
  expect(isImageFile(new File(["png"], "logo.png"))).toBe(true);
  expect(mimeTypeOfPath("/site/logo.svg")).toBe("application/octet-stream");
});

test.each(["notes.md", "dump.gz", "spec.docx", "server.log", "data.xyz", "Makefile"])(
  "%s goes up as plain bytes",
  (name) => {
    expect(mimeTypeOfPath(`/repo/${name}`)).toBe("application/octet-stream");
    expect(rasterImageType({ path: name })).toBeNull();
  },
);

test("an address's query and fragment do not count toward its extension", () => {
  expect(rasterImageType({ path: "/out/Plot.PNG?v=3#zoom" })).toBe("image/png");
  expect(fileTypeLabel("/out/report.pdf?download=1")).toBe("PDF");
  expect(fileTypeLabel("/out/README")).toBeNull();
});

test.each([
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["IMAGE/PNG; charset=binary", "image/png"],
  ["application/octet-stream", null],
  ["", "image/png"],
  [null, "image/png"],
] as const)("a given type %j decides before the name does", (mimeType, type) => {
  expect(rasterImageType({ mimeType, path: "/out/plot.png" })).toBe(type);
});

test("sizes read in B, KB and MB", () => {
  expect(fileSizeLabel(1023)).toBe("1023 B");
  expect(fileSizeLabel(1536)).toBe("1.5 KB");
  expect(fileSizeLabel(5 * 1024 * 1024)).toBe("5.0 MB");
});
