/** Fields whose contents are free text, where the system's typing assistance would act. */
const TEXT_FIELD = [
  "textarea",
  "input:not([type])",
  'input[type="text"]',
  'input[type="search"]',
  'input[type="url"]',
  'input[type="email"]',
  '[contenteditable]:not([contenteditable="false"])',
].join(",");

/** The attributes that turn off rewriting, capitalizing, predicting and underlining words. */
const NO_TYPING_ASSISTANCE = {
  autocorrect: "off",
  autocapitalize: "off",
  spellcheck: "false",
  writingsuggestions: "false",
} as const;

/**
 * Fields take commands, paths and code as often as prose, so the system's typing assistance stays
 * off in Stoa's own fields and the Agent Pane's composer alike: no autocorrection bubble ("g" →
 * "G"), automatic capitals, inline predictions or spelling underlines. The attributes are set as a
 * field is pointed at or focused, before the first keystroke. Terminals manage their own input, and
 * Android keeps its keyboard's behavior.
 */
export function installTextInputPolicy(documentRoot: Document = document) {
  const quiet = (event: Event) => {
    if (documentRoot.documentElement.dataset.client === "android") return;
    const field = event.target instanceof Element ? event.target.closest(TEXT_FIELD) : null;
    if (!field || field.closest(".xterm")) return;
    for (const [name, value] of Object.entries(NO_TYPING_ASSISTANCE))
      if (field.getAttribute(name) !== value) field.setAttribute(name, value);
  };
  documentRoot.addEventListener("pointerdown", quiet, true);
  documentRoot.addEventListener("focusin", quiet, true);
  return () => {
    documentRoot.removeEventListener("pointerdown", quiet, true);
    documentRoot.removeEventListener("focusin", quiet, true);
  };
}
