import { z } from "zod";
import { tagged } from "./pane-envelope.js";
import { absentText, count, maybeText, ordinal, text } from "./pane-fields.js";

/** A file the Host saved from an upload; the agent reads it at `path`. */
export const UploadedFileAttachmentSchema = tagged("uploaded_file", {
  id: text,
  fileName: text,
  mimeType: text,
  size: count,
  path: text,
});

/** Where a pasted text came from, when an integration supplied it. */
const textSource = z.object({
  provider: text,
  providerLabel: text,
  resourceType: text,
  id: text,
  identifier: text,
  title: text,
  url: text,
});

const reviewedLine = z.object({
  type: z.enum(["add", "remove", "context"]),
  oldLineNumber: ordinal.nullable(),
  newLineNumber: ordinal.nullable(),
  content: text,
});

const reviewComment = z.object({
  filePath: text,
  side: z.enum(["old", "new"]),
  lineNumber: ordinal,
  body: text,
  context: z.object({
    hunkHeader: text,
    targetLine: reviewedLine,
    lines: z.array(reviewedLine),
  }),
});

/** An issue or change request, named by its forge-side number. */
function forgeItem<Type extends string, Mime extends string, Shape extends z.ZodRawShape>(
  type: Type,
  mimeType: Mime,
  shape: Shape,
) {
  return tagged(type, {
    mimeType: z.literal(mimeType),
    number: ordinal,
    title: text,
    url: text,
    body: absentText,
    ...shape,
  });
}

const inRepository = { forge: text.default("github"), projectPath: maybeText };
const branches = { baseRefName: absentText, headRefName: absentText };

/** What a prompt carries besides its text and images, as the Pane sends it and the Host keeps it. */
export const AgentAttachmentSchema = z.discriminatedUnion("type", [
  UploadedFileAttachmentSchema,
  tagged("text", {
    mimeType: z.literal("text/plain"),
    text: text,
    title: absentText,
    externalResource: textSource.optional(),
  }),
  tagged("review", {
    mimeType: z.literal("application/stoa-review"),
    cwd: text,
    mode: z.enum(["uncommitted", "base", "all"]),
    baseRef: absentText,
    comments: z.array(reviewComment),
  }),
  forgeItem("forge_issue", "application/stoa-forge-issue", inRepository),
  forgeItem("forge_change_request", "application/stoa-forge-change-request", {
    ...inRepository,
    ...branches,
  }),
]);

export type AgentAttachment = z.output<typeof AgentAttachmentSchema>;
export type UploadedFileAttachment = z.output<typeof UploadedFileAttachmentSchema>;

/**
 * A prompt's attachments, keeping the ones this Pane can read: one it cannot, from a newer Pane or
 * Host, is left out rather than failing the prompt.
 */
export const agentAttachments = z
  .unknown()
  .transform((value): AgentAttachment[] =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const read = AgentAttachmentSchema.safeParse(entry);
          return read.success ? [read.data] : [];
        })
      : [],
  )
  .optional();
