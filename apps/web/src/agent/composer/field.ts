/**
 * The Composer's text field, as the Composer drives it. The textarea owns its text: nothing binds
 * its value, so keys, the caret and an input method's composition stay the browser's. A change is
 * reported as it happens, except while an input method composes, whose text is reported once when
 * the composition ends. The draft saves each change after its frame (`composer-draft`).
 *
 * The field outlives nothing, so it hands its caret, and whether it had or wanted the cursor, to
 * the Pane's editing session as it goes and takes them back as it comes. It wants the cursor back
 * when its Pane takes focus again with a fine pointer, and lets an on-screen keyboard go when its
 * Pane loses focus on a touch screen.
 */
import type { PaneDraft } from "@stoa/agent-core/composer-draft";
import { clampSelection } from "@stoa/agent-core/composer-policy";
import { pointerCanHover } from "@stoa/agent-core/web-pointer";
import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import type { FieldSelection, PaneComposer } from "./editing-session";

/** The field's text and caret at a moment. */
export interface FieldSnapshot {
  text: string;
  selection: FieldSelection;
}

export interface ComposerField {
  /** The textarea, once drawn. */
  element: Accessor<HTMLTextAreaElement | null>;
  /** Makes `textarea` the field; its keys go to `keyDown` and stay in it. */
  bind(textarea: HTMLTextAreaElement, keyDown: (event: KeyboardEvent) => void): void;
  /** Whether the text holds more than white space. */
  hasText: Accessor<boolean>;
  composing(): boolean;
  focused: Accessor<boolean>;
  /** The text as typed, a composing candidate included. */
  text(): string;
  snapshot(): FieldSnapshot;
  /** Sets the text (the caret at its end unless given) and saves it to the draft. */
  replaceText(text: string, selection?: FieldSelection): void;
  focus(): void;
  blur(): void;
  isFocused(): boolean;
  /** Calls `listener` with each new text, for the field's height. */
  onText(listener: (text: string) => void): void;
}

export function composerField(options: {
  draft: PaneDraft;
  session: PaneComposer;
  /** Whether the Composer's Pane has focus. */
  paneFocused: Accessor<boolean>;
  selected?(selection: FieldSelection): void;
  focusChanged?(focused: boolean): void;
}): ComposerField {
  const { draft, session } = options;
  // What was typed in the last frame is saved before this field reads the draft.
  draft.save();
  const element = signal<HTMLTextAreaElement | null>(null);
  let text = untrack(draft.text);
  let selection: FieldSelection = { start: text.length, end: text.length };
  let composing = false;
  let wantsFocus = false;
  const hasText = signal(text.trim() !== "");
  const focused = signal(false);
  const listeners: ((text: string) => void)[] = [];

  const noteText = (next: string) => {
    for (const listener of listeners) listener(next);
    text = next;
    hasText.set(next.trim() !== "");
  };
  const typed = (next: string) => {
    if (next === text) return;
    noteText(next);
    draft.editText(next);
  };
  /** Puts `next` in the textarea; the caret goes to `at`, or where the browser leaves it. */
  const show = (next: string, at?: FieldSelection) => {
    noteText(next);
    if (at) selection = at;
    const textarea = element.peek();
    if (!textarea) return;
    textarea.value = next;
    if (at) textarea.setSelectionRange(at.start, at.end);
  };
  const readSelection = () => {
    const textarea = element.peek();
    if (!textarea) return;
    const { selectionStart: start, selectionEnd: end } = textarea;
    if (start === selection.start && end === selection.end) return;
    selection = { start, end };
    options.selected?.(selection);
  };
  const setFocused = (value: boolean) => {
    // Losing focus with the Pane keeps the wish to have it back.
    if (value || untrack(options.paneFocused)) wantsFocus = value;
    focused.set(value);
    options.focusChanged?.(value);
  };

  const field: ComposerField = {
    element,
    composing: () => composing,
    hasText,
    focused,
    text: () => element.peek()?.value ?? text,
    snapshot() {
      const textarea = element.peek();
      if (!textarea) return { text, selection };
      return {
        text: textarea.value,
        selection: { start: textarea.selectionStart, end: textarea.selectionEnd },
      };
    },
    replaceText(next, at) {
      show(next, at ?? { start: next.length, end: next.length });
      draft.editText(next);
    },
    focus: () => element.peek()?.focus(),
    blur: () => element.peek()?.blur(),
    isFocused: () => element.peek() !== null && document.activeElement === element.peek(),
    onText: (listener) => {
      listeners.push(listener);
    },
    bind(textarea, keyDown) {
      textarea.value = text;
      textarea.addEventListener("input", () => {
        // The button acts on the visible value, including a single IME candidate.
        // Keep intermediate candidates out of the persisted draft.
        if (composing) hasText.set(textarea.value.trim() !== "");
        else typed(textarea.value);
        readSelection();
      });
      textarea.addEventListener("compositionstart", () => {
        composing = true;
      });
      textarea.addEventListener("compositionend", () => {
        composing = false;
        // Cancelling can restore the previous text without a final input event.
        hasText.set(textarea.value.trim() !== "");
        typed(textarea.value);
      });
      for (const name of ["select", "keyup", "mouseup", "focus"] as const)
        textarea.addEventListener(name, readSelection);
      textarea.addEventListener("focus", () => setFocused(true));
      textarea.addEventListener("blur", () => setFocused(false));
      textarea.addEventListener("keydown", (event) => {
        // The field's keys are its own, out of the Pane's handlers around it.
        event.stopPropagation();
        keyDown(event);
        readSelection();
      });
      element.set(textarea);
    },
  };

  const caretMoved = () => {
    if (document.activeElement === element.peek()) readSelection();
  };
  document.addEventListener("selectionchange", caretMoved);
  onCleanup(() => document.removeEventListener("selectionchange", caretMoved));

  // Text set from outside the field, such as a rewind putting its prompt back.
  const replacedAtStart = untrack(draft.replacement);
  effect(() => {
    const replacement = draft.replacement();
    if (replacement && replacement !== replacedAtStart) untrack(() => show(replacement.text));
  });

  // With its Pane, the field takes the cursor back if it wanted it, or lets go of it.
  effect(() => {
    const paneFocused = options.paneFocused();
    untrack(() => {
      if (paneFocused && pointerCanHover() && wantsFocus) field.focus();
      else if (!paneFocused && !pointerCanHover()) field.blur();
    });
  });

  // The field before this one left its caret and focus; the field is on the page by now.
  const left = session.takeKeptField();
  if (left)
    queueMicrotask(() => {
      if (!element.peek()?.isConnected) return;
      show(text, clampSelection(left.selection, text.length));
      if (left.focused && pointerCanHover()) {
        wantsFocus = true;
        if (untrack(options.paneFocused)) field.focus();
      }
    });
  onCleanup(
    session.connectField({
      getText: field.text,
      replaceText: field.replaceText,
      focus: field.focus,
    }),
  );
  onCleanup(() => {
    session.keepField({
      selection: field.snapshot().selection,
      focused: wantsFocus || focused.peek(),
    });
    options.focusChanged?.(false);
  });
  return field;
}
