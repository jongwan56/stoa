// @vitest-environment jsdom

import { signal } from "@stoa/view";
import { screen } from "@testing-library/dom";
import { expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { type FindReplace, PaneFind, type PaneFindHandle } from "./pane-find";

function bar(options: { replace?: FindReplace; canNavigate?: boolean } = {}) {
  const query = signal("needle");
  const status = signal("1/3");
  const calls = {
    onQueryChange: vi.fn((value: string) => query.set(value)),
    onNext: vi.fn(),
    onPrevious: vi.fn(),
    onClose: vi.fn(),
  };
  let handle: PaneFindHandle | undefined;
  mountView(
    () => (
      <PaneFind
        query={query}
        status={status}
        canNavigate={options.canNavigate ?? true}
        replace={options.replace}
        handle={(given) => {
          handle = given;
        }}
        {...calls}
      />
    ),
    {},
  );
  const field = screen.getByRole("textbox", { name: "패널에서 찾기" }) as HTMLInputElement;
  return { query, status, calls, field, handle: () => handle };
}

const key = (target: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

test("the bar is a named group holding the search words, the matches and its buttons", async () => {
  const { field } = bar();
  expect(screen.getByRole("group", { name: "찾기" })).toBeTruthy();
  expect(field.value).toBe("needle");
  expect(screen.getByRole("status").textContent).toBe("1/3");
  for (const name of ["이전 일치 항목", "다음 일치 항목", "찾기 닫기"])
    expect(screen.getByRole("button", { name })).toBeTruthy();
  // No replace toggle where the text cannot change.
  expect(screen.queryByRole("button", { name: "바꾸기 표시 전환" })).toBeNull();
  await settle();
  expect(document.activeElement).toBe(field);
});

test("Enter goes to the next match, Shift+Enter to the previous, Escape closes", () => {
  const { field, calls } = bar();
  expect(key(field, { key: "Enter" }).defaultPrevented).toBe(true);
  key(field, { key: "Enter", shiftKey: true });
  key(field, { key: "Escape" });
  expect(calls.onNext).toHaveBeenCalledTimes(1);
  expect(calls.onPrevious).toHaveBeenCalledTimes(1);
  expect(calls.onClose).toHaveBeenCalledTimes(1);
});

test("keys composing a character are left to the field", () => {
  const { field, calls } = bar();
  const composing = key(field, { key: "Enter", isComposing: true });
  expect(composing.defaultPrevented).toBe(false);
  key(field, { key: "Enter", keyCode: 229 });
  expect(calls.onNext).not.toHaveBeenCalled();
});

test("Enter on a button presses the button, not the next match", () => {
  const { calls } = bar();
  key(screen.getByRole("button", { name: "찾기 닫기" }), { key: "Enter" });
  expect(calls.onNext).not.toHaveBeenCalled();
});

test("the find shortcut and the handle select the search words again", () => {
  const { field, handle } = bar();
  const select = vi.spyOn(field, "select");
  key(field, { key: "f", ctrlKey: true, metaKey: false });
  key(field, { key: "f", metaKey: true, ctrlKey: false });
  expect(select).toHaveBeenCalled();
  select.mockClear();
  handle()?.focus();
  expect(document.activeElement).toBe(field);
  expect(select).toHaveBeenCalled();
});

test("typing reports the words, and the field follows the search only where they differ", () => {
  const { field, query, calls } = bar();
  field.value = "needles";
  field.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(calls.onQueryChange).toHaveBeenCalledWith("needles");
  query.set("other");
  expect(field.value).toBe("other");
});

test("without matches the arrows rest", () => {
  bar({ canNavigate: false });
  const previous = screen.getByRole("button", { name: "이전 일치 항목" }) as HTMLButtonElement;
  expect(previous.disabled).toBe(true);
});

test("the replace line opens from its toggle and replaces one match or all", () => {
  const replace: FindReplace = {
    value: "pin",
    onChange: vi.fn(),
    onReplace: vi.fn(),
    onReplaceAll: vi.fn(),
  };
  bar({ replace });
  const toggle = screen.getByRole("button", { name: "바꾸기 표시 전환" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("textbox", { name: "바꿀 내용" })).toBeNull();
  toggle.click();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const field = screen.getByRole("textbox", { name: "바꿀 내용" }) as HTMLInputElement;
  expect(field.value).toBe("pin");
  field.value = "pins";
  field.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(replace.onChange).toHaveBeenCalledWith("pins");
  screen.getByRole("button", { name: "바꾸기" }).click();
  screen.getByRole("button", { name: "모두 바꾸기" }).click();
  expect(replace.onReplace).toHaveBeenCalledTimes(1);
  expect(replace.onReplaceAll).toHaveBeenCalledTimes(1);
});
