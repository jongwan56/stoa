// @vitest-environment jsdom
import { focusWithRetries } from "@stoa/agent-core/focus-input";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  document.body.innerHTML = "";
});

const frames = async (count: number) => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
};

/** An editor that can take focus once `ready()` is called. */
function lateEditor() {
  const editor = document.createElement("textarea");
  let ready = false;
  return {
    editor,
    ready: () => {
      ready = true;
    },
    request: {
      focus: () => {
        if (!ready) return;
        document.body.append(editor);
        editor.focus();
      },
      isFocused: () => document.activeElement === editor,
    },
  };
}

test("keeps trying until the editor can take focus", async () => {
  const { editor, ready, request } = lateEditor();
  const succeeded = vi.fn();
  focusWithRetries({ ...request, onSuccess: succeeded });
  await frames(2);
  ready();
  await frames(4);
  expect(document.activeElement).toBe(editor);
  expect(succeeded).toHaveBeenCalledOnce();
});

test("stands down once the user puts focus on another control", async () => {
  const { ready, request } = lateEditor();
  const pill = document.createElement("button");
  document.body.append(pill);
  focusWithRetries(request);
  await frames(2);
  pill.focus();
  pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  ready();
  await frames(6);
  expect(document.activeElement).toBe(pill);
});

test("still takes the cursor when the page moved focus by itself while loading", async () => {
  const { editor, ready, request } = lateEditor();
  const scroller = document.createElement("div");
  scroller.tabIndex = -1;
  document.body.append(scroller);
  focusWithRetries(request);
  await frames(2);
  scroller.focus();
  ready();
  await frames(6);
  expect(document.activeElement).toBe(editor);
});
