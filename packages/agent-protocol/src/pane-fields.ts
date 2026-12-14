import { z } from "zod";

// The field types the Pane wire is made of, each named once so every message reads them alike.

export const text = z.string();
export const maybeText = text.optional();
export const textOrNull = text.nullable();
/** A text an older Host may leave out or send as null. */
export const absentText = text.nullish();
export const flag = z.boolean();
export const maybeFlag = flag.optional();
export const maybeNumber = z.number().optional();
export const numberOrNull = z.number().nullable();
/** A JSON object whose fields belong to the provider or another reader, passed on as they are. */
export const fields = z.record(text, z.unknown());
export const stringMap = z.record(text, text);
/** A size, count or timeline position, from zero. */
export const count = z.number().int().nonnegative();
/** A count or number that starts at one: a line, a step, an issue. */
export const ordinal = z.number().int().positive();
export const textList = z.array(text);

/** Which rows of a timeline a page holds: the newest, or those before or after a cursor. */
export const timelineDirection = z.enum(["tail", "before", "after"]);
/** A timeline as the Host keeps it, merged into rows the Pane draws, or as it was recorded. */
export const timelineProjection = z.enum(["projected", "canonical"]);
export const explorerMode = z.enum(["list", "file"]);
export const entryKind = z.enum(["file", "directory"]);
export const severity = z.enum(["info", "warning", "error"]);
