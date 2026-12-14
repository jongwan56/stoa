import {
  fileNameOfPath,
  localImagePath,
  pathOfFileUri,
  previewAttachmentId,
} from "@stoa/agent-core/attachment-source";
import { expect, test } from "vitest";

test.each([
  ["file:///work/charts/photo.png", "/work/charts/photo.png"],
  ["file:///D:/Reports/photo.png", "D:/Reports/photo.png"],
  ["file://files/team/report", "\\\\files\\team\\report"],
  ["file://files/team/photo%23n.png", "\\\\files\\team\\photo#n.png"],
  ["charts/relative.png", "charts/relative.png"],
])("the file URI %s names the Host path %s", (uri, path) => {
  expect(pathOfFileUri(uri)).toBe(path);
});

test("an encoded drive path an answer names is decoded to the Host path", () => {
  expect(localImagePath("D:%5CReports%5Cphoto.png")).toBe("D:/Reports/photo.png");
  expect(localImagePath("file:///work/saved.png")).toBe("/work/saved.png");
});

test.each([
  "https://media.example.net/photo%20n.png",
  "data:image/png;base64,AA%20",
  "blob:https://docs.example.net/figure%20n",
  "/tmp/raw-100%.png",
])("a Markdown image at %s keeps its address when decoded", (source) => {
  expect(localImagePath(source, { decodeHref: true })).toBe(source);
});

test("a local path keeps its percent escapes unless it is a Markdown href", () => {
  expect(localImagePath("/tmp/chart%20draft.png")).toBe("/tmp/chart%20draft.png");
  expect(localImagePath("/tmp/chart%20draft.png", { decodeHref: true })).toBe(
    "/tmp/chart draft.png",
  );
});

test.each([
  ["/work/charts/photo.png", "photo.png"],
  ["C:\\Reports\\q3.png", "q3.png"],
  ["/work/charts/", "charts"],
  ["  ", null],
  [null, null],
])("the file name of %j is %j", (path, name) => {
  expect(fileNameOfPath(path)).toBe(name);
});

test("a preview kept by an earlier release is found under the same id", () => {
  const kept = {
    mimeType: "image/png",
    path: "C:/project/profile.png",
    size: 512,
    modifiedAt: "2026-11-20T00:00:00Z",
    byteLength: 12,
    revision: "revision",
  };
  expect(previewAttachmentId(kept)).toBe("preview_512_uhmhg");
  expect(previewAttachmentId({ ...kept, revision: "changed" })).not.toBe("preview_512_uhmhg");
});
