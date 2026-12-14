import { suggestionCursor } from "@stoa/agent-core/suggestion-navigation";
import { root, signal } from "@stoa/view/reactive";
import { expect, test, vi } from "vitest";

const key = (name: string) => ({ key: name, preventDefault: vi.fn() });

function cursor(items: string[]) {
  const visible = signal(true);
  const options = signal<readonly string[]>(items);
  const query = signal("");
  const chosen: string[] = [];
  const escaped = vi.fn();
  const onEscape = signal<(() => void) | undefined>(escaped);
  const state = root(() =>
    suggestionCursor({
      visible,
      options,
      query,
      choose: (item) => chosen.push(item),
      escape: onEscape,
    }),
  );
  return { ...state, visible, options, query, chosen, escape: onEscape, escaped };
}

test("the choice starts on the best match, drawn last beside the field, and wraps", () => {
  const list = cursor(["third", "second", "best"]);
  expect(list.selectedIndex()).toBe(2);
  expect(list.keyPress(key("ArrowDown"))).toBe(true);
  expect(list.selectedIndex()).toBe(0);
  list.keyPress(key("ArrowUp"));
  list.keyPress(key("ArrowUp"));
  expect(list.selectedIndex()).toBe(1);
});

test("Enter and Tab take the choice; a new query starts over on the best match", () => {
  const list = cursor(["b", "a"]);
  list.keyPress(key("ArrowUp"));
  const enter = key("Enter");
  expect(list.keyPress(enter)).toBe(true);
  expect(enter.preventDefault).toHaveBeenCalled();
  list.query.set("x");
  list.keyPress(key("Tab"));
  expect(list.chosen).toEqual(["b", "a"]);
});

test("Escape goes to the list only when it may close; a hidden list takes no keys", () => {
  const list = cursor(["a"]);
  expect(list.keyPress(key("Escape"))).toBe(true);
  expect(list.escaped).toHaveBeenCalledOnce();
  list.escape.set(undefined);
  expect(list.keyPress(key("Escape"))).toBe(false);
  list.visible.set(false);
  expect(list.keyPress(key("ArrowUp"))).toBe(false);
  expect(list.keyPress(key("Enter"))).toBe(false);
  expect(list.selectedIndex()).toBe(-1);
});
