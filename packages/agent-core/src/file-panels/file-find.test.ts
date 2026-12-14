import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { EditorFind } from "@stoa/agent-core/file-search";
import { afterEach, expect, test } from "vitest";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function editor(doc: string, readOnly = false) {
  const find = new EditorFind();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [find.editorExtension, EditorState.readOnly.of(readOnly)],
    }),
  });
  views.push(view);
  return { find, view };
}

test("find opens on the editor's top edge, and closing it gives the editor focus back", () => {
  const { find, view } = editor("alpha\nbeta\n");
  expect(find.state().open).toBe(false);
  find.open(view);
  expect(find.state()).toMatchObject({ open: true, placement: "top", readOnly: false });
  find.close();
  expect(find.state().open).toBe(false);
  expect(view.hasFocus).toBe(true);
});

test("searching counts the matches and selects the first one from the cursor on", () => {
  const { find, view } = editor("one two\none two\none two\n");
  find.open(view);
  view.dispatch({ selection: { anchor: 9 } });
  find.searchFor("two");
  expect(find.state()).toMatchObject({ query: "two", total: 3, current: 2, limited: false });
  find.forward();
  expect(find.state().current).toBe(3);
  find.back();
  expect(find.state().current).toBe(2);
  find.searchFor("three");
  expect(find.state()).toMatchObject({ total: 0, current: 0 });
});

test("a query with a line break leaves the query as it was", () => {
  const { find, view } = editor("a b\n");
  find.open(view);
  find.searchFor("a");
  find.searchFor("a\nb");
  expect(find.state().query).toBe("a");
});

test("replacing changes the selected match or all of them", () => {
  const { find, view } = editor("cat cat cat");
  find.open(view);
  find.searchFor("cat");
  find.replaceBy("dog");
  find.replaceOne();
  expect(view.state.doc.toString()).toBe("dog cat cat");
  find.replaceEvery();
  expect(view.state.doc.toString()).toBe("dog dog dog");
  expect(find.state().total).toBe(0);
});

test("read-only text says there is nothing to replace", () => {
  const { find, view } = editor("x", true);
  find.open(view);
  expect(find.state().readOnly).toBe(true);
});

test("counting stops at ten thousand matches and says there are more", () => {
  const { find, view } = editor("a".repeat(10_001));
  find.open(view);
  find.searchFor("a");
  expect(find.state()).toMatchObject({ total: 10_000, limited: true });
});
