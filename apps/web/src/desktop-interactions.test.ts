// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { installDesktopInteractionPolicy } from "./desktop-interactions";

let uninstall: (() => void) | undefined;

beforeEach(() => {
  document.documentElement.dataset.client = "desktop";
  document.body.innerHTML = "";
});

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  delete document.documentElement.dataset.client;
  delete document.documentElement.dataset.nativePlatform;
  delete document.documentElement.dataset.nativeWindowChrome;
});

test("desktop policy prevents browser-native drag and context menus", () => {
  uninstall = installDesktopInteractionPolicy();
  const button = document.body.appendChild(document.createElement("button"));
  const pointerHandler = vi.fn();
  button.addEventListener("pointerdown", pointerHandler);

  expect(dispatch(button, "dragstart")).toBe(true);
  expect(dispatch(button, "contextmenu")).toBe(true);
  expect(dispatchPointer(button, 2)).toBe(true);
  expect(pointerHandler).not.toHaveBeenCalled();
});

test("web clients retain browser-native interactions", () => {
  document.documentElement.dataset.client = "web";
  uninstall = installDesktopInteractionPolicy();
  const link = document.body.appendChild(document.createElement("a"));

  expect(dispatch(link, "dragstart")).toBe(false);
  expect(dispatch(link, "contextmenu")).toBe(false);
});

test("desktop policy lets application context menus handle secondary clicks", () => {
  uninstall = installDesktopInteractionPolicy();
  const button = document.body.appendChild(document.createElement("button"));
  button.dataset.appContextMenu = "";
  const label = button.appendChild(document.createElement("span"));
  const contextHandler = vi.fn((event: Event) => event.preventDefault());
  const pointerHandler = vi.fn();
  button.addEventListener("contextmenu", contextHandler);
  button.addEventListener("pointerdown", pointerHandler);

  expect(dispatch(label, "contextmenu")).toBe(true);
  expect(contextHandler).toHaveBeenCalledOnce();
  expect(dispatchPointer(label, 2)).toBe(false);
  expect(pointerHandler).toHaveBeenCalledOnce();
  expect(dispatch(label, "dragstart")).toBe(true);
});

test("desktop policy lets the Agent Pane handle secondary clicks", () => {
  uninstall = installDesktopInteractionPolicy();
  const panel = document.body.appendChild(document.createElement("div"));
  panel.dataset.agentRoot = "";
  const message = panel.appendChild(document.createElement("span"));
  const contextHandler = vi.fn();
  const pointerHandler = vi.fn();
  panel.addEventListener("contextmenu", contextHandler);
  panel.addEventListener("pointerdown", pointerHandler);

  expect(dispatch(message, "contextmenu")).toBe(true);
  expect(contextHandler).toHaveBeenCalledOnce();
  expect(dispatchPointer(message, 2)).toBe(false);
  expect(pointerHandler).toHaveBeenCalledOnce();
});

test("text fields and selected text keep the system text menu", () => {
  uninstall = installDesktopInteractionPolicy();
  const input = document.body.appendChild(document.createElement("input"));
  const checkbox = document.body.appendChild(document.createElement("input"));
  checkbox.type = "checkbox";
  const editor = document.body.appendChild(document.createElement("div"));
  editor.setAttribute("contenteditable", "true");
  const editorText = editor.appendChild(document.createElement("span"));
  const paragraph = document.body.appendChild(document.createElement("p"));
  paragraph.textContent = "선택한 문장";
  const other = document.body.appendChild(document.createElement("p"));
  other.textContent = "선택하지 않은 문장";
  const terminal = document.body.appendChild(document.createElement("div"));
  terminal.className = "xterm";
  const terminalInput = terminal.appendChild(document.createElement("textarea"));

  expect(dispatch(input, "contextmenu")).toBe(false);
  expect(dispatchPointer(input, 2)).toBe(false);
  expect(dispatch(editorText, "contextmenu")).toBe(false);
  expect(dispatch(checkbox, "contextmenu")).toBe(true);
  expect(dispatch(terminalInput, "contextmenu")).toBe(true);

  expect(dispatch(paragraph, "contextmenu")).toBe(true);
  const selection = document.getSelection();
  selection?.selectAllChildren(paragraph);
  expect(dispatch(paragraph, "contextmenu")).toBe(false);
  expect(dispatch(other, "contextmenu")).toBe(true);
  selection?.removeAllRanges();
});

test("Windows system-overlay drag regions retain their system menu", () => {
  document.documentElement.dataset.nativePlatform = "windows";
  document.documentElement.dataset.nativeWindowChrome = "systemOverlay";
  uninstall = installDesktopInteractionPolicy();
  const dragRegion = document.body.appendChild(document.createElement("div"));
  dragRegion.dataset.tauriDragRegion = "deep";
  const label = dragRegion.appendChild(document.createElement("span"));
  const button = dragRegion.appendChild(document.createElement("button"));

  expect(dispatch(label, "contextmenu")).toBe(false);
  expect(dispatch(button, "contextmenu")).toBe(true);
  expect(dispatchPointer(label, 2)).toBe(false);
  expect(dispatchPointer(button, 2)).toBe(true);
  expect(dispatch(label, "dragstart")).toBe(true);
});

function dispatch(target: Element, type: string) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function dispatchPointer(target: Element, button: number) {
  const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
