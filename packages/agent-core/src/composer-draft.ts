/**
 * A Composer's hold on its unsent input in the app's drafts (`drafts.ts`), under one draft key: a
 * live conversation and a new agent's draft keep theirs the same way.
 *
 * The field owns what is typed. Each change is staged and written once the frame it was typed in
 * has painted, so a keystroke never waits on the store, and anything staged is written at once
 * when the page hides or goes. Text set from elsewhere (a rewind putting its prompt back) is
 * written at once and offered to the field as a `replacement`.
 */

import { publishAfterFrame } from "@stoa/agent-core/after-frame";
import type { OwnAttachment } from "@stoa/agent-core/attachments/types";
import { type Accessor, computed, signal } from "@stoa/view/reactive";
import { draftInput, editDraftText, flushDrafts, settleDraft, updateDraftInput } from "./drafts";

/** The saved text of a composer's draft. */
export type ComposerTextSource = Accessor<string>;

type Attachments = OwnAttachment[];
export type AttachmentChange = Attachments | ((current: Attachments) => Attachments);

/** Text set from outside the field; each one is a new object, so the same text set twice counts. */
export interface DraftReplacement {
  readonly text: string;
}

export interface PaneDraft {
  readonly key: string;
  /** The saved text, followed reactively. */
  readonly text: ComposerTextSource;
  /** The saved attachments; a new list only when an item changed. */
  readonly attachments: Accessor<Attachments>;
  /** The latest text set from outside the field, if any. */
  readonly replacement: Accessor<DraftReplacement | null>;
  /** The field's text changed: saved after the frame. */
  editText(text: string): void;
  /** Sets the text from outside the field, saving it now. */
  replaceText(text: string): void;
  setAttachments(change: AttachmentChange): void;
  /** Empties the draft once it was sent, or given up. */
  clear(lifecycle: "sent" | "abandoned"): void;
  /** Writes what is staged, and the drafts, now. */
  save(): void;
  /** Saves when the page hides or goes, until the returned function is called; that saves too. */
  attach(): () => void;
}

const none: Attachments = [];

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function paneDraft(key: string): PaneDraft {
  const staged = publishAfterFrame((text: string) => editDraftText(key, text));
  const replacement = signal<DraftReplacement | null>(null);
  const save = () => {
    staged.flush();
    flushDrafts();
  };
  return {
    key,
    text: () => draftInput(key)?.text ?? "",
    attachments: computed(() => draftInput(key)?.attachments ?? none, { equals: sameItems }),
    replacement,
    editText: (text) => staged.stage(text),
    replaceText(text) {
      staged.cancel();
      editDraftText(key, text);
      replacement.set({ text });
    },
    setAttachments(change) {
      updateDraftInput(key, (input) => ({
        ...input,
        attachments: typeof change === "function" ? change(input.attachments) : change,
      }));
    },
    clear(lifecycle) {
      staged.cancel();
      settleDraft(key, lifecycle);
    },
    save,
    attach() {
      const hidden = () => {
        if (document.visibilityState === "hidden") save();
      };
      document.addEventListener("visibilitychange", hidden);
      window.addEventListener("pagehide", save);
      return () => {
        document.removeEventListener("visibilitychange", hidden);
        window.removeEventListener("pagehide", save);
        save();
      };
    },
  };
}
