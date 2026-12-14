import { attachmentsToSend } from "@stoa/agent-core/composer/attachments/submit";
import {
  withWorkspaceFile,
  workspaceFile,
  workspaceFileDetail,
  workspaceFileForAgent,
  workspaceFileKey,
} from "@stoa/agent-core/file-attachment";
import { expect, test } from "vitest";

const path = "src/report.ts";
const file = workspaceFile({ path });
const selection = workspaceFile({
  path,
  selection: { kind: "line_range", startLine: 6, endLine: 10 },
});

test("a whole file and its selected lines are separate composer entries", () => {
  const queue = [file];
  expect(withWorkspaceFile(queue, { ...file })).toBe(queue);
  expect(withWorkspaceFile(queue, selection)).toEqual([file, selection]);
  expect(file.selection).toEqual({ kind: "whole_file" });
  expect(workspaceFileKey(file)).not.toBe(workspaceFileKey(selection));
  expect(workspaceFileDetail(file)).toBe(path);
  expect(workspaceFileDetail(selection)).toBe(`${path} · 6-10`);
});

test("a file selection reaches the Host as a reference independent of uploaded images", () => {
  const image = {
    kind: "image" as const,
    metadata: {
      id: "chart",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: "chart-file",
      createdAt: 31,
    },
  };
  const parent = [image, file];
  expect(withWorkspaceFile(parent, file)).toBe(parent);
  expect(withWorkspaceFile(parent, selection)).toEqual([image, file, selection]);
  const envelope = workspaceFileForAgent(selection);
  expect(envelope).toEqual({
    title: "report.ts",
    mimeType: "text/plain",
    type: "text",
    text: `Workspace file: ${path}\nLines: 6-10`,
  });
  expect(attachmentsToSend([selection])).toEqual({
    images: [],
    attachments: [envelope],
  });
});
