import { effect, root } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { PaneComposer } from "./editing-session";

test("each command chosen goes after the field's text, until the field goes", () => {
  const editing = new PaneComposer();
  let typed = "Fix the build";
  const replaced: { text: string; caret: number }[] = [];
  const focus = vi.fn();
  const detach = editing.connectField({
    getText: () => typed,
    replaceText(text, selection) {
      typed = text;
      replaced.push({ text, caret: selection.start });
    },
    focus,
  });
  editing.appendCommand("/review");
  editing.appendCommand("/status");
  expect(replaced).toEqual([
    { text: "Fix the build /review ", caret: 22 },
    { text: "Fix the build /review /status ", caret: 30 },
  ]);
  expect(focus).toHaveBeenCalledTimes(2);
  expect(editing.fieldText()).toBe(typed);

  detach();
  editing.appendCommand("/compact");
  expect(replaced).toHaveLength(2);
  expect(editing.fieldText()).toBeNull();
});

test("an empty field takes the command without a leading space", () => {
  const editing = new PaneComposer();
  let typed = "";
  editing.connectField({
    getText: () => typed,
    replaceText: (text) => {
      typed = text;
    },
    focus: () => {},
  });
  editing.appendCommand("/review");
  expect(typed).toBe("/review ");
});

test("full screen is followed by readers and changes only when it does", () => {
  const editing = new PaneComposer();
  const seen: boolean[] = [];
  const dispose = root((dispose) => {
    effect(() => {
      seen.push(editing.fullscreen());
    });
    return dispose;
  });
  for (const open of [true, true, false, false]) editing.setFullscreen(open);
  expect(seen).toEqual([false, true, false]);
  dispose();
});

test("the next field finds the caret and focus the last one left, once", () => {
  const editing = new PaneComposer();
  expect(editing.takeKeptField()).toBeNull();
  const left = { selection: { start: 2, end: 6 }, focused: true };
  editing.keepField(left);
  expect(editing.takeKeptField()).toEqual(left);
  expect(editing.takeKeptField()).toBeNull();
});
