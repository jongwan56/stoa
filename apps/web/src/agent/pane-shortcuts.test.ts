import { createPaneShortcutMatcher } from "@stoa/agent-core/pane-shortcuts";
import { expect, test } from "vitest";

function key(key: string, code: string, modifiers = {}) {
  return {
    key,
    code,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    ...modifiers,
  };
}

test("uses the physical keyboard's defaults for the selected platform and scope", () => {
  const mac = createPaneShortcutMatcher(true);
  expect(mac(key("l", "KeyL", { metaKey: true }), "other")?.id).toBe("message-input.focus");
  expect(mac(key("l", "KeyL", { ctrlKey: true }), "other")).toBeNull();
  const windows = createPaneShortcutMatcher(false);
  expect(windows(key("l", "KeyL", { ctrlKey: true }), "terminal")).toBeNull();
  const mode = key("Tab", "Tab", { shiftKey: true });
  expect(windows(mode, "other")).toBeNull();
  expect(windows(mode, "message-input")).toBeNull();
  expect(windows(key("Escape", "Escape"), "other")).toBeNull();
});
