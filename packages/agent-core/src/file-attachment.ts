import type * as Attachments from "@stoa/agent-core/attachments/types";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import { z } from "zod";

type WorkspaceFile = Attachments.WorkspaceFileAttachment;
type Lines = Attachments.FileLines;

/**
 * A workspace file put in the Composer: the whole file or a range of its lines, by its path in the
 * workspace. It reaches the agent as a short text naming the file and lines, which the agent reads
 * itself.
 */

const lineNumber = z.number().int().positive();

/** The stored form of a workspace file attachment, as a draft keeps it. */
export const workspaceFileSchema = z.object({
  kind: z.literal("workspace_file"),
  path: z.string().refine((path) => path.trim() !== ""),
  selection: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("whole_file") }),
    z
      .object({ kind: z.literal("line_range"), startLine: lineNumber, endLine: lineNumber })
      .refine((range) => range.startLine <= range.endLine),
  ]),
});

/** The path as given, trimmed and without a leading `./`. */
const inWorkspace = (path: string) => path.trim().replace(/^\.\//, "");

/** `start-end` for a range of lines; null for the whole file. */
const lines = (selection: Lines) =>
  selection.kind === "line_range" ? `${selection.startLine}-${selection.endLine}` : null;

export function isWorkspaceFile(value: unknown): value is WorkspaceFile {
  return workspaceFileSchema.safeParse(value).success;
}

export function workspaceFile(input: { path: string; selection?: Lines }): WorkspaceFile {
  return {
    kind: "workspace_file",
    path: inWorkspace(input.path),
    selection: input.selection ?? { kind: "whole_file" },
  };
}

/** Tells attachments apart: one per file and range, the whole file being a range of its own. */
export function workspaceFileKey(attachment: WorkspaceFile): string {
  const range = lines(attachment.selection);
  return `${inWorkspace(attachment.path)}:${range === null ? "whole_file" : `line_range:${range}`}`;
}

/** `items` with `incoming` at the end, unless the same file and range is there already. */
export function withWorkspaceFile(
  items: Attachments.OwnAttachment[],
  incoming: WorkspaceFile,
): Attachments.OwnAttachment[] {
  const key = workspaceFileKey(incoming);
  const present = items.some(
    (item) => item.kind === "workspace_file" && workspaceFileKey(item) === key,
  );
  return present ? items : [...items, incoming];
}

/** What the agent receives: a text attachment titled with the file's name. */
export function workspaceFileForAgent(
  attachment: WorkspaceFile,
): Extract<AgentAttachment, { type: "text" }> {
  const { path } = attachment;
  const range = lines(attachment.selection);
  return {
    type: "text",
    mimeType: "text/plain",
    title: path.split("/").at(-1) ?? path,
    text: range === null ? `Workspace file: ${path}` : `Workspace file: ${path}\nLines: ${range}`,
  };
}

/** The line under the attachment's name: its path, and its lines when it is a range. */
export function workspaceFileDetail(attachment: WorkspaceFile): string {
  const range = lines(attachment.selection);
  return range === null ? attachment.path : `${attachment.path} · ${range}`;
}
