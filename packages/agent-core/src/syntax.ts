import {
  getLanguageForFile,
  isLanguageSupported,
  loadLanguageForFile,
  type SyntaxLanguage,
} from "@stoa/agent-core/highlight";
import { signal } from "@stoa/view/reactive";

/**
 * The grammars a code surface colors with. JavaScript and TypeScript come with the Pane; any other
 * grammar is fetched the first time code in its language is shown, and every surface that asked
 * for it reads it again once it has arrived.
 */

/** Counts grammars that finished loading, so readers of a missing grammar look again. */
const arrivals = signal(0);
const requested = new Set<string>();

function fetchGrammar(filename: string): void {
  if (requested.has(filename)) return;
  requested.add(filename);
  void loadLanguageForFile(filename).then((language) => {
    if (language) arrivals.update((count) => count + 1);
    // A failed fetch may be tried again by the next surface that shows the language.
    else requested.delete(filename);
  });
}

/**
 * The grammar for code named `filename`, or null while it loads or when there is none. Read inside
 * an effect or a derived value, it is read again once the grammar arrives.
 */
export function syntaxGrammar(filename: string | null | undefined): SyntaxLanguage | null {
  if (!filename) return null;
  arrivals();
  const ready = getLanguageForFile(filename);
  if (!ready && isLanguageSupported(filename)) fetchGrammar(filename);
  return ready;
}
