// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { installTextInputPolicy } from "./text-input-policy";

let uninstall: (() => void) | undefined;

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  document.body.replaceChildren();
  delete document.documentElement.dataset.client;
});

function assistance(element: Element) {
  return ["autocorrect", "autocapitalize", "spellcheck", "writingsuggestions"].map((name) =>
    element.getAttribute(name),
  );
}

test("a focused field turns off autocorrection, capitals, predictions and underlines", () => {
  document.documentElement.dataset.client = "desktop";
  uninstall = installTextInputPolicy();
  const composer = document.body.appendChild(document.createElement("textarea"));
  const input = document.body.appendChild(document.createElement("input"));
  const editor = document.body.appendChild(document.createElement("div"));
  editor.setAttribute("contenteditable", "true");
  const line = editor.appendChild(document.createElement("span"));

  composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  line.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

  for (const field of [composer, input, editor])
    expect(assistance(field)).toEqual(["off", "off", "false", "false"]);
});

test("checkboxes, terminals and Android keep their own behavior", () => {
  document.documentElement.dataset.client = "web";
  uninstall = installTextInputPolicy();
  const checkbox = document.body.appendChild(document.createElement("input"));
  checkbox.type = "checkbox";
  const terminal = document.body.appendChild(document.createElement("div"));
  terminal.className = "xterm";
  const terminalInput = terminal.appendChild(document.createElement("textarea"));
  checkbox.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  terminalInput.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(assistance(checkbox)).toEqual([null, null, null, null]);
  expect(assistance(terminalInput)).toEqual([null, null, null, null]);

  document.documentElement.dataset.client = "android";
  const field = document.body.appendChild(document.createElement("textarea"));
  field.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(assistance(field)).toEqual([null, null, null, null]);
});
