import type { OwnAttachment } from "@stoa/agent-core/attachments/types";
import {
  ForgeSearchItemSchema,
  UploadedFileAttachmentSchema,
} from "@stoa/agent-protocol/pane-wire";
import { z } from "zod";
import { workspaceFileSchema } from "./file-attachment";
import type { StoredFormat } from "./persisted";

/** What a composer holds before it is sent: its text and attachments. */
export interface DraftContent {
  text: string;
  attachments: OwnAttachment[];
}

/**
 * A composer's input and where it stands. Only `active` drafts are kept across reloads; a draft
 * that was sent or emptied stays in memory for a while so its images are not collected early.
 */
export interface KeptDraft {
  input: DraftContent;
  lifecycle: "active" | "sent" | "abandoned";
  updatedAt: number;
}

/** Every Composer's draft, by its key (`draft-key`). */
export type DraftsByKey = Record<string, KeptDraft>;

const forgeItem = (kind: "forge_issue" | "forge_change_request") =>
  z.object({ kind: z.literal(kind), item: ForgeSearchItemSchema });

/**
 * An attachment a person put in a draft, as drafts keep it. `attachments/types` names its types
 * after this, so what a draft holds and what it reads back are the same thing.
 */
const kept = z.object({
  id: z.string(),
  mimeType: z.string(),
  storageType: z.literal("web-indexeddb"),
  storageKey: z.string(),
  fileName: z.string().nullish(),
  byteSize: z.number().int().nonnegative().nullish(),
  createdAt: z.number(),
});
export const userAttachmentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), metadata: kept }),
  z.object({ kind: z.literal("local_file"), metadata: kept }),
  z.object({ kind: z.literal("file"), attachment: UploadedFileAttachmentSchema }),
  workspaceFileSchema,
  forgeItem("forge_issue"),
  forgeItem("forge_change_request"),
]);

const storedInput = z.object({ text: z.string(), attachments: z.array(z.unknown()) });
const storedDrafts = z.object({ version: z.literal(1), drafts: z.record(z.string(), z.unknown()) });

/**
 * `stoa-drafts` holds `{ version: 1, drafts: { [draftKey]: { text, attachments } } }`: the
 * active drafts only. A draft that no longer reads as valid is dropped alone; the others stay.
 * An attachment that no longer reads is dropped alone; its draft keeps its text and the others.
 */
export const draftFormat: StoredFormat<DraftsByKey> = {
  read(stored) {
    const drafts: DraftsByKey = Object.create(null);
    const file = storedDrafts.safeParse(stored);
    if (!file.success) return drafts;
    const loadedAt = Date.now();
    for (const [key, value] of Object.entries(file.data.drafts)) {
      const input = storedInput.safeParse(value);
      if (!input.success) continue;
      const attachments = input.data.attachments.flatMap((attachment) => {
        const read = userAttachmentSchema.safeParse(attachment);
        return read.success ? [read.data] : [];
      });
      drafts[key] = {
        input: { text: input.data.text, attachments },
        lifecycle: "active",
        updatedAt: loadedAt,
      };
    }
    return drafts;
  },
  write(drafts) {
    const active: Record<string, DraftContent> = {};
    for (const [key, record] of Object.entries(drafts))
      if (record.lifecycle === "active") active[key] = record.input;
    return { version: 1, drafts: active };
  },
  delay: 200,
};
