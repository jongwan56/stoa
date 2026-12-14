/** A key pressed in the Composer's field, with the field's text and selection as it was. */
export interface ComposerKeyPressEvent {
  key: string;
  /** Shift, Alt, Ctrl or Meta was held. */
  hasModifier: boolean;
  preventDefault(): void;
  input: { text: string; selection: { start: number; end: number } };
}

/**
 * Brings back the prompts sent before, newest first, as the CLI's history does: Up in an empty
 * field shows the last one, Up again the one before, Down the next newer one and, past the newest,
 * the empty field again. A recalled prompt of several lines takes Up only on its first line and
 * Down only on its last, so the arrows still move through its lines; a modifier or a selection
 * leaves the arrows to the field.
 */

export class ComposerRecall {
  private position: { offset: number; prompt: string } | undefined;

  isShowing(text: string) {
    return this.position?.prompt === text;
  }

  handleKeyPress(
    { key, hasModifier, input }: ComposerKeyPressEvent,
    history: () => readonly string[],
  ) {
    const {
      text,
      selection: { start, end },
    } = input;
    const direction = key === "ArrowUp" ? 1 : key === "ArrowDown" ? -1 : 0;
    if (!direction || hasModifier || start !== end) return null;

    const showing = this.isShowing(text) ? this.position : undefined;
    if (!showing) {
      this.position = undefined;
      return direction === 1 && !text ? this.read(history(), 0) : null;
    }

    if (direction === 1) {
      const firstBreak = text.indexOf("\n");
      if (firstBreak !== -1 && start > firstBreak) return null;
    } else if (start <= text.lastIndexOf("\n")) {
      return null;
    }

    const offset = showing.offset + direction;
    if (offset < 0) {
      this.position = undefined;
      return "";
    }
    return this.read(history(), offset);
  }

  private read(history: readonly string[], offset: number) {
    const prompt = history[offset];
    if (prompt === undefined) return null;
    this.position = { offset, prompt };
    return prompt;
  }
}
