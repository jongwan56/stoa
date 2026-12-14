import {
  clampSelection,
  type EnterPress,
  effectiveSendBehavior,
  enterSend,
  foldsToolbar,
  glyphRailOffset,
  sendCommands,
  typedOnScreen,
} from "@stoa/agent-core/composer-policy";
import { describe, expect, test } from "vitest";

describe("sending while the agent runs", () => {
  test("a queue preference interrupts while a question or approval holds the agent", () => {
    expect(effectiveSendBehavior("queue", true)).toBe("interrupt");
    expect(effectiveSendBehavior("queue", false)).toBe("queue");
    expect(effectiveSendBehavior("steer", true)).toBe("steer");
    expect(effectiveSendBehavior("interrupt", true)).toBe("interrupt");
  });

  test("a running turn offers the other send: queueing, or sending when the default queues", () => {
    expect(sendCommands({ behavior: "steer", running: true, canQueue: true })).toEqual({
      primary: "send",
      alternate: "queue",
    });
    expect(sendCommands({ behavior: "interrupt", running: true, canQueue: true })).toEqual({
      primary: "send",
      alternate: "queue",
    });
    expect(sendCommands({ behavior: "queue", running: true, canQueue: true })).toEqual({
      primary: "queue",
      alternate: "send",
    });
  });

  test("an idle agent, or no queue to keep prompts in, only sends", () => {
    for (const behavior of ["steer", "interrupt", "queue"] as const)
      expect(sendCommands({ behavior, running: false, canQueue: true })).toEqual({
        primary: "send",
        alternate: null,
      });
    expect(sendCommands({ behavior: "queue", running: true, canQueue: false }).primary).toBe(
      "send",
    );
  });
});

describe("Enter in the field", () => {
  const press = (keys: Partial<EnterPress>) =>
    enterSend({
      sendsOnEnter: true,
      shortcut: "enter",
      hasAlternate: false,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      ...keys,
    });

  test("sends, and Shift+Enter adds a line", () => {
    expect(press({})).toBe("primary");
    expect(press({ shiftKey: true })).toBeNull();
    expect(press({ shiftKey: true, metaKey: true, hasAlternate: true })).toBeNull();
  });

  test("Cmd or Ctrl makes the other send while there is one", () => {
    expect(press({ metaKey: true })).toBe("primary");
    expect(press({ metaKey: true, hasAlternate: true })).toBe("alternate");
    expect(press({ ctrlKey: true, hasAlternate: true })).toBe("alternate");
  });

  test("with the Mod+Enter shortcut only Mod+Enter sends", () => {
    const modEnter = { shortcut: "mod-enter" as const, hasAlternate: true };
    expect(press(modEnter)).toBeNull();
    expect(press({ ...modEnter, metaKey: true })).toBe("primary");
    expect(press({ ...modEnter, ctrlKey: true })).toBe("primary");
  });

  test("adds a line on a phone-sized layout whatever is held", () => {
    for (const keys of [{}, { metaKey: true }, { ctrlKey: true, hasAlternate: true }])
      expect(press({ ...keys, sendsOnEnter: false })).toBeNull();
  });

  test("from an on-screen keyboard reports no physical key, which only counts without a mouse", () => {
    expect(typedOnScreen({ code: "" }, false)).toBe(true);
    expect(typedOnScreen({}, false)).toBe(true);
    expect(typedOnScreen({ code: "Enter" }, false)).toBe(false);
    expect(typedOnScreen({ code: "NumpadEnter" }, false)).toBe(false);
    expect(typedOnScreen({ code: "" }, true)).toBe(false);
  });
});

test("the toolbar folds under the field only inline, while a keyboard is up", () => {
  expect(foldsToolbar({ keyboardOpen: true, fullscreen: false })).toBe(true);
  expect(foldsToolbar({ keyboardOpen: true, fullscreen: true })).toBe(false);
  expect(foldsToolbar({ keyboardOpen: false, fullscreen: false })).toBe(false);
});

test("a rail glyph's drawn edge lines up with the text", () => {
  // A 16px glyph draws to 6.67px from its centre; in a 28px button that is 7.33px in from its edge.
  expect(glyphRailOffset(28, 16)).toBeCloseTo(-7.333, 3);
  expect(glyphRailOffset(44, 20)).toBeCloseTo(-13.667, 3);
});

test("a caret kept from an earlier field fits the text it comes back to", () => {
  expect(clampSelection({ start: 3, end: 9 }, 12)).toEqual({ start: 3, end: 9 });
  expect(clampSelection({ start: 3, end: 9 }, 7)).toEqual({ start: 3, end: 7 });
  expect(clampSelection({ start: 3, end: 9 }, 2)).toEqual({ start: 2, end: 2 });
  expect(clampSelection({ start: -4, end: 5 }, 8)).toEqual({ start: 0, end: 5 });
});
