/**
 * The composers' unsent input, across every Pane of this browser, kept in `localStorage` so a
 * reload or a reopened Pane finds it again. Keys come from `draft-key.ts`.
 */

import { leasedAttachmentIds } from "@stoa/agent-core/attachment-leases";
import type { TrayAttachment } from "@stoa/agent-core/attachments/types";
import { contextAttachmentScopes } from "@stoa/agent-core/context-attachments";
import { createAttempts } from "@stoa/agent-core/create-agent";
import { sweepAttachments } from "@stoa/agent-core/pane-attachments";
import { draftStoreName } from "./draft-owner";
import { type DraftContent, type DraftsByKey, draftFormat, type KeptDraft } from "./draft-storage";
import { livePaneModels } from "./pane-model";
import { persisted } from "./persisted";

export type { DraftContent } from "./draft-storage";

const drafts = persisted(draftStoreName("stoa-drafts"), draftFormat);
const blank: DraftContent = { text: "", attachments: [] };
/** How long a sent or emptied draft is remembered, so its images outlive the send. */
const settledFor = 5 * 60_000;

function active(record: KeptDraft | undefined): DraftContent | undefined {
  return record?.lifecycle === "active" ? record.input : undefined;
}

/** The unsent input under `key`, if any. Reading it inside a tracked scope follows its changes. */
export function draftInput(key: string): DraftContent | undefined {
  return active(drafts()[key]);
}

function save(key: string, input: DraftContent, lifecycle?: KeptDraft["lifecycle"]) {
  const now = Date.now();
  const state = lifecycle ?? (input.text || input.attachments.length ? "active" : "abandoned");
  drafts.update((all) => {
    const kept: DraftsByKey = {};
    for (const [other, record] of Object.entries(all)) {
      if (
        state === "active" ||
        record.lifecycle === "active" ||
        now - record.updatedAt < settledFor
      )
        kept[other] = record;
    }
    kept[key] = { input, lifecycle: state, updatedAt: now };
    return kept;
  });
}

/** Sets the text under `key`, keeping its attachments. */
export function editDraftText(key: string, text: string): void {
  const input = active(drafts.peek()[key]) ?? blank;
  if (input.text !== text) save(key, { ...input, text });
}

/** Rewrites the input under `key`; images no draft or message holds any more are deleted. */
export function updateDraftInput(key: string, change: (input: DraftContent) => DraftContent): void {
  save(key, change(active(drafts.peek()[key]) ?? blank));
  collectUnusedImages();
}

/** Empties the input under `key`, remembering that it was `sent` or `abandoned`. */
export function settleDraft(key: string, lifecycle: "sent" | "abandoned"): void {
  if (!Object.hasOwn(drafts.peek(), key)) return;
  save(key, blank, lifecycle);
  collectUnusedImages();
}

/** Writes a change that is still waiting to `localStorage`. */
export function flushDrafts(): void {
  drafts.flush();
}

/** Forgets every draft in memory, for tests that reuse one key. */
export function resetDrafts(): void {
  drafts.set(Object.create(null));
  drafts.flush();
}

let collecting = false;

/** Deletes stored images that no draft, queued or shown message, or context holds any more. */
function collectUnusedImages() {
  if (collecting) return;
  collecting = true;
  queueMicrotask(() => {
    collecting = false;
    const held = new Set<string>(leasedAttachmentIds());
    const holdImages = (attachments: readonly TrayAttachment[]) => {
      for (const attachment of attachments)
        if (attachment.kind === "image" || attachment.kind === "local_file")
          held.add(attachment.metadata.id);
    };
    for (const record of Object.values(drafts.peek()))
      if (record.lifecycle === "active") holdImages(record.input.attachments);
    for (const attempt of Object.values(createAttempts.peek()))
      if (attempt.lifecycle === "active")
        for (const image of attempt.images ?? []) held.add(image.id);
    for (const model of livePaneModels()) {
      for (const queued of model.queues.peek().values())
        for (const message of queued) holdImages(message.attachments);
      for (const rows of model.heldRows())
        for (const row of rows)
          if (row.kind === "user_message") for (const image of row.images ?? []) held.add(image.id);
    }
    for (const attachments of Object.values(contextAttachmentScopes.peek()))
      for (const attachment of attachments)
        if (attachment.kind === "browser_element" && attachment.attachment.screenshot)
          held.add(attachment.attachment.screenshot.id);
    void sweepAttachments(held).catch((error) => {
      console.warn("[Drafts] Failed to collect unused images", error);
    });
  });
}
