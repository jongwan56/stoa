/**
 * The Composer field's height. The field is measured by a hidden textarea of the same font,
 * padding and width holding the same text: the height that text needs, kept between the field's
 * least and greatest heights, and the number of lines it draws. The copy follows the field's
 * computed style again when the field changes width, when its bounds or presentation change, and
 * once fonts finish loading.
 */
import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";

/** The computed style the copy takes from the field, all that decides how text wraps. */
const COPIED = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "text-indent",
  "white-space",
  "word-wrap",
  "overflow-wrap",
  "word-break",
  "tab-size",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
] as const;

interface Calibration {
  field: HTMLElement;
  width: number;
  /** Vertical padding, which the line count leaves out. */
  padding: number;
  lineHeight: number;
}

function hiddenCopy(): HTMLTextAreaElement {
  const copy = document.createElement("textarea");
  copy.setAttribute("aria-hidden", "true");
  copy.tabIndex = -1;
  copy.readOnly = true;
  copy.rows = 1;
  copy.style.cssText =
    "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;overflow:hidden;border:0;margin:0;resize:none;box-sizing:border-box";
  return copy;
}

export interface FieldHeight {
  /** The height the field takes. */
  height: Accessor<number>;
  /** The lines its text draws. */
  lines: Accessor<number>;
  /** The field's text is now `text`. */
  measure(text: string): void;
  /** Back to the least height, as when the field is emptied by a send. */
  reset(): void;
}

export function fieldHeight(options: {
  field: Accessor<HTMLTextAreaElement | null>;
  min: Accessor<number>;
  max: Accessor<number>;
  /** Full screen draws the field elsewhere: its style is read again. */
  fullscreen: Accessor<boolean>;
  /** The field's text now. */
  text(): string;
}): FieldHeight {
  const height = signal(untrack(options.min));
  const lines = signal(1);
  const copy = hiddenCopy();
  document.body.append(copy);
  let calibration: Calibration | null = null;

  const hold = (wanted: number) => {
    const fitted = Math.max(untrack(options.min), Math.min(untrack(options.max), wanted));
    if (Math.abs(fitted - height.peek()) >= 1) height.set(fitted);
  };

  const calibrate = (field: HTMLElement, width: number): Calibration => {
    const style = getComputedStyle(field);
    for (const property of COPIED)
      copy.style.setProperty(property, style.getPropertyValue(property));
    copy.style.width = `${width}px`;
    return {
      field,
      width,
      padding: Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom),
      lineHeight: Number.parseFloat(style.lineHeight),
    };
  };

  const measure = (text: string, restyle = false) => {
    const field = untrack(options.field);
    const width = field?.clientWidth ?? 0;
    if (!field || width <= 0) return;
    if (restyle || calibration?.field !== field || calibration.width !== width)
      calibration = calibrate(field, width);
    // A last empty line has no height of its own in a textarea's scroll height.
    copy.value = text.endsWith("\n") ? `${text} ` : text;
    const needed = copy.scrollHeight;
    if (calibration.lineHeight > 0)
      lines.set(Math.round((needed - calibration.padding) / calibration.lineHeight));
    hold(needed);
  };
  // Measured once the change that asked for it is on the page.
  const remeasure = () => queueMicrotask(() => measure(options.text(), true));

  const fontsLoaded = () => remeasure();
  document.fonts?.addEventListener("loadingdone", fontsLoaded);
  onCleanup(() => {
    document.fonts?.removeEventListener("loadingdone", fontsLoaded);
    copy.remove();
  });

  effect(() => {
    options.min();
    options.max();
    options.fullscreen();
    options.field();
    remeasure();
  });

  effect(() => {
    const field = options.field();
    // Full screen draws the field at another width.
    options.fullscreen();
    if (!field || typeof ResizeObserver === "undefined") return;
    let width: number | undefined;
    const observer = new ResizeObserver((entries) => {
      for (const { contentRect } of entries) {
        if (contentRect.width === width) continue;
        width = contentRect.width;
        measure(options.text(), true);
      }
    });
    observer.observe(field);
    onCleanup(() => observer.disconnect());
  });

  return {
    height,
    lines,
    measure: (text) => measure(text),
    reset: () => hold(untrack(options.min)),
  };
}
