/**
 * @vitest-environment jsdom
 */

import { root, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { reloadRequired } from "./protocol-guard";
import {
  HIDDEN_BEFORE_RELOAD_MS,
  nothingUnsent,
  RETURN_WINDOW_MS,
  reloadNeeded,
  watchMissingCode,
  webAutoUpdate,
} from "./web-update";

let visibility: "visible" | "hidden" = "visible";
const show = (state: "visible" | "hidden") => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};
const pass = (ms: number) => vi.advanceTimersByTime(ms);
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mount(changed: boolean) {
  const reload = vi.fn();
  const value = signal(changed);
  root((stop) => {
    dispose = stop;
    webAutoUpdate(value, reload);
  });
  return { reload, rerender: (next: boolean) => value.set(next) };
}

test("a page left hidden applies a new Web once it has been hidden long enough", () => {
  const { reload } = mount(true);
  pass(HIDDEN_BEFORE_RELOAD_MS * 2);
  expect(reload).not.toHaveBeenCalled();
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS - 1);
  expect(reload).not.toHaveBeenCalled();
  pass(1);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a page looked at again before that is left alone", () => {
  const { reload } = mount(true);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS - 1);
  show("visible");
  pass(HIDDEN_BEFORE_RELOAD_MS);
  expect(reload).not.toHaveBeenCalled();
});

test("nothing happens without a new Web", () => {
  const { reload } = mount(false);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS * 2);
  expect(reload).not.toHaveBeenCalled();
});

test("a new Web found as the page returns is applied before the page is touched", () => {
  const { reload, rerender } = mount(false);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS);
  show("visible");
  // The versions are read again on return and only then show the new Web.
  pass(RETURN_WINDOW_MS - 1);
  rerender(true);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a returning page that was touched, or returned long ago, keeps its notice", () => {
  const touched = mount(false);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS);
  show("visible");
  window.dispatchEvent(new Event("pointerdown"));
  touched.rerender(true);
  expect(touched.reload).not.toHaveBeenCalled();
  dispose?.();

  const late = mount(false);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS);
  show("visible");
  pass(RETURN_WINDOW_MS + 1);
  late.rerender(true);
  expect(late.reload).not.toHaveBeenCalled();
});

test("text waiting in a field or an open dialog keeps the page", () => {
  const field = document.createElement("textarea");
  document.body.append(field);
  field.value = "half a message";
  const { reload } = mount(true);
  show("hidden");
  pass(HIDDEN_BEFORE_RELOAD_MS);
  expect(reload).not.toHaveBeenCalled();
});

test("what counts as unsent", () => {
  expect(nothingUnsent()).toBe(true);
  const terminal = document.createElement("textarea");
  terminal.className = "xterm-helper-textarea";
  terminal.value = "ls";
  const empty = document.createElement("input");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.value = "on";
  document.body.append(terminal, empty, checkbox);
  expect(nothingUnsent()).toBe(true);

  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  editor.textContent = "draft";
  document.body.append(editor);
  expect(nothingUnsent()).toBe(false);
  editor.remove();

  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  expect(nothingUnsent()).toBe(false);
});

test("code this Web can no longer load asks for a reload without locking the page", () => {
  watchMissingCode();
  expect(reloadNeeded()).toBe(false);
  window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
  expect(reloadNeeded()).toBe(true);
  expect(reloadRequired()).toBe(false);
});
