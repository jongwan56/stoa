/**
 * The Composer of one conversation Pane, beyond any one drawing of its field: whether the editor
 * is full screen, where the Pane puts an agent command it inserts, and the caret and focus one
 * field leaves for the next (a draft becoming its agent, a Pane shown again).
 */
import { type Accessor, signal } from "@stoa/view";

/** A range of the field's text, as offsets; a caret when both ends meet. */
export interface FieldSelection {
  start: number;
  end: number;
}

/** What the field on screen lets the Composer do with it. */
interface ConnectedField {
  getText(): string;
  replaceText(text: string, selection: FieldSelection): void;
  focus(): void;
}

/** The caret a field left behind, and whether it had, or was about to take, the focus. */
export interface KeptField {
  selection: FieldSelection;
  focused: boolean;
}

export class PaneComposer {
  readonly #fullscreen = signal(false);
  #field: ConnectedField | null = null;
  #kept: KeptField | null = null;

  /** Whether the editor covers the Pane; followed reactively. */
  readonly fullscreen: Accessor<boolean> = this.#fullscreen;

  setFullscreen(open: boolean): void {
    this.#fullscreen.set(open);
  }

  /** The field's text as typed, or null while no field is drawn. */
  readonly fieldText = (): string | null => this.#field?.getText() ?? null;

  /** Returns focus to the Composer's current field. */
  readonly focusField = (): void => this.#field?.focus();

  /** Makes `field` the one commands go into, until the returned function is called. */
  connectField(field: ConnectedField): () => void {
    this.#field = field;
    return () => {
      if (this.#field === field) this.#field = null;
    };
  }

  /** Puts `command` after the field's text, a space apart, and the cursor after it. */
  appendCommand(command: string): void {
    const field = this.#field;
    if (!field) return;
    const typed = field.getText();
    const text = `${typed}${typed === "" || /\s$/.test(typed) ? "" : " "}${command} `;
    field.replaceText(text, { start: text.length, end: text.length });
    field.focus();
  }

  /** Keeps the caret and focus of a field that goes, for the next one. */
  keepField(field: KeptField): void {
    this.#kept = field;
  }

  /** What the last field left, once: a second call finds nothing. */
  takeKeptField(): KeptField | null {
    const kept = this.#kept;
    this.#kept = null;
    return kept;
  }
}
