import { rewindsMessages } from "@stoa/agent-core/rewind";
import { expect, test, vi } from "vitest";
import {
  type ComposerAccess,
  createComposerRestore,
  restoreComposerTextIfEmpty,
} from "./rewind-restore";

test.each([
  ["", "before rewind"],
  ["already edited", "already edited"],
  ["  ", "  "],
])("a rewind fills an empty draft and keeps what was typed (%j)", (currentText, expected) => {
  expect(restoreComposerTextIfEmpty({ currentText, rewoundText: "before rewind" })).toBe(expected);
});

test.each([
  ["conversation", true],
  ["files", false],
  ["both", true],
] as const)("the %s rewind gives words back only when it takes messages back", (mode, expected) =>
  expect(rewindsMessages(mode)).toBe(expected),
);

test("a rewind's words go to the Composer it started in, never one that moved on", () => {
  const setText = vi.fn();
  const onRewindComplete = vi.fn();
  let access: ComposerAccess = {
    scope: "first",
    readEditorText: () => "typed since the last saved frame",
    textSource: () => "",
    setText,
    onRewindComplete,
  };
  const restore = createComposerRestore(() => access);

  restore.capture()("previous message");
  // The editor's live text counts, even before it is saved.
  expect(setText).not.toHaveBeenCalled();
  expect(onRewindComplete).toHaveBeenCalledTimes(1);

  const earlier = restore.capture();
  access = { ...access, scope: "second", readEditorText: () => null };
  earlier("previous message in the old conversation");
  expect(setText).not.toHaveBeenCalled();
  expect(onRewindComplete).toHaveBeenCalledTimes(1);

  restore.capture()("previous message in this conversation");
  expect(setText).toHaveBeenCalledExactlyOnceWith("previous message in this conversation");
  expect(onRewindComplete).toHaveBeenCalledTimes(2);
});
