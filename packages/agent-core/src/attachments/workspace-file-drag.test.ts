import { expect, test } from "vitest";
import type { WorkspaceFileAttachment } from "./types";
import * as drag from "./workspace-file-drag";

const lines: WorkspaceFileAttachment = {
  kind: "workspace_file",
  path: "docs/release.md",
  selection: { kind: "line_range", startLine: 4, endLine: 9 },
};
const from = { serverId: "studio-mac", workspaceId: "release" };
const carried = drag.writeWorkspaceFileDrag({ version: 1, ...from, attachment: lines });

test("a dragged file arrives with its selected lines and where it came from", () => {
  expect(drag.readWorkspaceFileDrag(carried)).toEqual({
    version: 1,
    ...from,
    attachment: lines,
  });
});

test("drag data that is not a workspace file of this version is refused", () => {
  const backwards = { ...lines, selection: { kind: "line_range", startLine: 9, endLine: 4 } };
  for (const data of [
    "not json",
    "null",
    JSON.stringify({ version: 2, ...from, attachment: lines }),
    JSON.stringify({ version: 1, serverId: "", workspaceId: "release", attachment: lines }),
    JSON.stringify({ version: 1, ...from, attachment: backwards }),
  ])
    expect(drag.readWorkspaceFileDrag(data)).toBeNull();
});

test("a Composer takes a dragged file only from its own Host and workspace", () => {
  const payload = drag.readWorkspaceFileDrag(carried);
  if (!payload) throw new Error("the drag data did not read back");
  expect(drag.acceptWorkspaceFileDrop({ payload, ...from })).toEqual(lines);
  expect(drag.acceptWorkspaceFileDrop({ payload, ...from, serverId: "laptop" })).toBeNull();
  expect(drag.acceptWorkspaceFileDrop({ payload, ...from, workspaceId: "main" })).toBeNull();
});
