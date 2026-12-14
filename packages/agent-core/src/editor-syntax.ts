import type { Language } from "@codemirror/language";
import {
  getCodeMirrorLanguage,
  isCodeMirrorLanguageSupported,
  loadCodeMirrorLanguage,
} from "@stoa/agent-core/highlight/codemirror-languages";
import { signal } from "@stoa/view/reactive";

const arrivals = signal(0);
const requested = new Set<string>();

function fetchEditorGrammar(filename: string): void {
  if (requested.has(filename)) return;
  requested.add(filename);
  void loadCodeMirrorLanguage(filename).then((language) => {
    if (language) arrivals.update((count) => count + 1);
    else requested.delete(filename);
  });
}

/** The CodeMirror `Language` (with editor `.extension`) for `filename`, loaded lazily when needed. */
export function editorGrammar(filename: string | null | undefined): Language | null {
  if (!filename) return null;
  arrivals();
  const ready = getCodeMirrorLanguage(filename);
  if (!ready && isCodeMirrorLanguageSupported(filename)) fetchEditorGrammar(filename);
  return ready;
}
