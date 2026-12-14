import { z } from "zod";
import { UploadedFileAttachmentSchema } from "./pane-attachments.js";
import { AgentTextSchema, paneReply } from "./pane-envelope.js";
import {
  count,
  entryKind,
  explorerMode,
  flag,
  maybeText,
  numberOrNull,
  text,
  textList,
  textOrNull,
} from "./pane-fields.js";

const at = { cwd: text, path: text };
const answers = { requestId: text };
const watch = { subscriptionId: text };
const outcome = { error: textOrNull };
const failure = { error: text, errorText: AgentTextSchema };
const stamp = { modifiedAt: text, revision: maybeText };
const contentKind = z.enum(["text", "image", "binary"]);
const change = { ...answers, ...outcome, errorText: AgentTextSchema, success: flag };

/** A file as one read of it found it. */
export const FileVersionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    ...at,
    ...stamp,
    kind: contentKind.optional(),
    mimeType: maybeText,
    size: count,
  }),
  z.object({ status: z.literal("missing"), ...at }),
  z.object({ status: z.literal("error"), ...at, ...failure }),
]);

/** How a save went: written, refused because the file changed since it was read, or failed. */
export const FileWriteResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("written"), ...stamp, size: z.number() }),
  z.object({ status: z.literal("conflict"), version: FileVersionSchema }),
  z.object({ status: z.literal("error"), ...failure }),
]);

const listing = z.object({
  path: text,
  entries: z.array(
    z.object({
      name: text,
      path: text,
      kind: entryKind,
      size: z.number(),
      modifiedAt: text,
    }),
  ),
});

const opened = z.object({
  path: text,
  ...stamp,
  mimeType: maybeText,
  kind: contentKind,
  encoding: z.enum(["utf-8", "base64", "none"]),
  content: maybeText,
  size: z.number(),
});

/** The Host's answers about the files of a Pane's working directory. */
export const paneFileReplies = [
  paneReply("directory_suggestions_response", {
    ...answers,
    ...outcome,
    directories: textList,
    entries: z.array(z.object({ path: text, kind: entryKind })).default([]),
  }),
  paneReply("file_explorer_response", {
    ...answers,
    ...outcome,
    ...at,
    mode: explorerMode,
    directory: listing.nullable(),
    file: opened.nullable(),
  }),
  paneReply("fs.file.subscribe.response", { ...answers, ...watch, initial: FileVersionSchema }),
  paneReply("fs.file.unsubscribe.response", { ...answers, ...watch }),
  paneReply("fs.file.update", { ...watch, version: FileVersionSchema }),
  paneReply("fs.file.write.response", { ...answers, result: FileWriteResultSchema }),
  paneReply("fs.entry.create.response", {
    ...change,
    cwd: text,
    parentPath: text,
    path: textOrNull,
  }),
  paneReply("fs.entry.rename.response", {
    ...change,
    ...at,
    renamedPath: textOrNull,
  }),
  paneReply("fs.entry.duplicate.response", {
    ...change,
    ...at,
    duplicatedPath: textOrNull,
  }),
  paneReply("fs.entry.delete.response", { ...change, ...at }),
  paneReply("file_download_token_response", {
    ...answers,
    ...at,
    ...outcome,
    token: textOrNull,
    fileName: textOrNull,
    mimeType: textOrNull,
    size: numberOrNull,
  }),
  paneReply("file.upload.response", {
    ...answers,
    ...outcome,
    file: UploadedFileAttachmentSchema.nullable(),
  }),
] as const;

export type FileVersion = z.output<typeof FileVersionSchema>;
export type FileWriteResult = z.output<typeof FileWriteResultSchema>;
