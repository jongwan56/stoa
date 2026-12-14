import type { ComposerTextSource } from "@stoa/agent-core/composer-draft";
import type { ComposerRestore } from "@stoa/agent-core/rewind";
import { createContext } from "@stoa/view";

/** What the Composer holds now, and how to put words in it and follow a finished rewind. */
export interface ComposerAccess {
  /** The conversation the Composer writes to. */
  scope: string;
  readEditorText(): string | null;
  textSource: ComposerTextSource;
  setText(text: string): void;
  onRewindComplete(): void;
}

/** The Pane's Composer, for the views of its conversation's messages. */
export const RewindRestore = createContext<ComposerRestore | null>(null, "rewind-restore");

/** Words a rewind gives back go in only where the Composer is empty; typed text stays. */
export function restoreComposerTextIfEmpty(input: { currentText: string; rewoundText: string }) {
  return input.currentText || input.rewoundText;
}

/**
 * The restore for the Composer `access` reads as it is now. A rewind that finishes after the
 * Composer moved on to another conversation leaves it alone.
 */
export function createComposerRestore(access: () => ComposerAccess): ComposerRestore {
  return {
    capture() {
      const started = access().scope;
      return (words) => {
        const composer = access();
        if (composer.scope !== started) return;
        const draft = composer.readEditorText() ?? composer.textSource();
        const filled = restoreComposerTextIfEmpty({ currentText: draft, rewoundText: words });
        if (filled !== draft) composer.setText(filled);
        composer.onRewindComplete();
      };
    },
  };
}
