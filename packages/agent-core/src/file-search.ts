import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  SearchQuery,
  search,
  searchKeymap,
  setSearchQuery,
} from "@codemirror/search";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, type ViewUpdate } from "@codemirror/view";
import { type Accessor, signal } from "@stoa/view/reactive";

/** Counting stops here; the bar then says "N+". */
const COUNT_LIMIT = 10_000;
const HIDDEN_PANEL = "stoa-file-find";

export type FindEdge = "top" | "bottom";

export interface EditorFindState {
  open: boolean;
  /** Which edge of the editor the bar sits on. */
  placement: FindEdge;
  query: string;
  replacement: string;
  /** The order of the selected match, 0 when the selection is not a match. */
  current: number;
  total: number;
  /** There are more matches than were counted. */
  limited: boolean;
  /** The text cannot change, so there is nothing to replace. */
  readOnly: boolean;
}

const shut: EditorFindState = {
  open: false,
  placement: "top",
  query: "",
  replacement: "",
  current: 0,
  total: 0,
  limited: false,
  readOnly: true,
};

function sameState(a: EditorFindState, b: EditorFindState) {
  return (Object.keys(a) as (keyof EditorFindState)[]).every((field) => a[field] === b[field]);
}

/**
 * Find (and replace) in a file's CodeMirror editor, drawn by the Pane rather than CodeMirror. The
 * editor's own search keeps the query and the matches and opens and closes with its keys; this
 * model hides its panel, counts the matches, and says which one is selected. The Pane's bar sits
 * over the editor's top edge and moves to the bottom when it would cover the selected match, and
 * the editor keeps scrolled matches clear of it. A query is one line: a pasted line break leaves
 * the query as it was.
 */
export class EditorFind {
  private readonly current = signal<EditorFindState>(shut, { equals: sameState });
  readonly state: Accessor<EditorFindState> = this.current;
  /** Where each counted match starts: where it ends and its order. */
  private readonly starts = new Map<number, { to: number; order: number }>();
  private editor: EditorView | null = null;
  private bar: HTMLElement | null = null;
  private stopWatchingBar: (() => void) | undefined;

  /** The editor extension: CodeMirror's search with its panel hidden and the Pane's margins. */
  readonly editorExtension: Extension = [
    EditorView.theme({ [`.cm-panel.${HIDDEN_PANEL}`]: { display: "none" } }),
    search({ literal: true, top: true, createPanel: (view) => this.panel(view) }),
    EditorView.scrollMargins.of((editor) => {
      const covered = this.coveredHeight(editor);
      return covered ? { [this.current.peek().placement]: covered } : null;
    }),
    EditorState.transactionExtender.of((tr) => {
      const breaksLine = (change: (typeof tr.effects)[number]) =>
        change.is(setSearchQuery) && /\n|\r/.test(change.value.search);
      if (!tr.effects.some(breaksLine)) return null;
      return { effects: setSearchQuery.of(getSearchQuery(tr.startState)) };
    }),
    // The Pane takes the find shortcut itself, so it also works with focus outside the editor.
    keymap.of(searchKeymap.filter(({ key }) => key !== "Mod-f")),
  ];

  /** Opens find in `view`, or the editor it last opened in. */
  open = (view: EditorView | null = this.editor) => {
    if (!view) return;
    openSearchPanel(view);
  };

  /** Closes find and gives the editor focus back. */
  close = () => {
    if (!this.editor) return;
    closeSearchPanel(this.editor);
    this.editor.focus();
  };

  forward = () => {
    if (this.editor) findNext(this.editor);
  };
  back = () => {
    if (this.editor) findPrevious(this.editor);
  };
  replaceOne = () => {
    if (this.editor) replaceNext(this.editor);
  };
  replaceEvery = () => {
    if (this.editor) replaceAll(this.editor);
  };

  replaceBy = (replacement: string) => {
    this.setQuery(this.current.peek().query, replacement);
  };

  /** Searches for `query`, selecting the first match from the cursor on. */
  searchFor = (query: string) => {
    this.setQuery(query, this.current.peek().replacement);
    const view = this.editor;
    if (!view || this.starts.size === 0) return;
    view.dispatch({ selection: { anchor: view.state.selection.main.from } });
    findNext(view);
  };

  /** The Pane's bar, measured against the selected match as its size changes; null when gone. */
  setBar = (bar: HTMLElement | null) => {
    if (bar === this.bar) return;
    this.stopWatchingBar?.();
    this.stopWatchingBar = undefined;
    this.bar = bar;
    if (!bar) return;
    const sizes = new ResizeObserver(() => this.placeBar());
    sizes.observe(bar);
    this.stopWatchingBar = () => sizes.disconnect();
    this.placeBar();
  };

  private setQuery(search: string, replace: string) {
    this.editor?.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search, replace, literal: true })),
    });
  }

  /** CodeMirror's panel, which stays hidden: its life is find's being open. */
  private panel(view: EditorView) {
    this.editor = view;
    const dom = view.dom.ownerDocument.createElement("div");
    dom.className = HIDDEN_PANEL;
    return {
      dom,
      top: true,
      mount: () => this.read(view, { count: true, opening: true }),
      update: (change: ViewUpdate) => {
        const queried = !getSearchQuery(change.startState).eq(getSearchQuery(change.state));
        if (change.docChanged || queried || change.selectionSet)
          this.read(view, { count: change.docChanged || queried });
        else if (change.geometryChanged || change.viewportChanged) this.placeBar();
      },
      destroy: () => this.current.set({ ...this.current.peek(), open: false, placement: "top" }),
    };
  }

  /** Takes the query, the selection and (when `count`) the matches from the editor. */
  private read(
    view: EditorView,
    { count, opening = false }: { count: boolean; opening?: boolean },
  ) {
    const searched = getSearchQuery(view.state);
    let limited = this.current.peek().limited;
    if (count) {
      this.starts.clear();
      limited = false;
      if (searched.valid) {
        const matches = searched.getCursor(view.state);
        for (let match = matches.next(); !match.done; match = matches.next()) {
          if (this.starts.size === COUNT_LIMIT) {
            limited = true;
            break;
          }
          const { from, to } = match.value;
          this.starts.set(from, { to, order: this.starts.size + 1 });
        }
      }
    }
    const { from, to } = view.state.selection.main;
    const selected = this.starts.get(from);
    const state = this.current.peek();
    this.current.set({
      ...state,
      ...(opening ? { open: true, placement: "top" as const } : null),
      query: searched.search,
      replacement: searched.replace,
      readOnly: view.state.readOnly,
      total: this.starts.size,
      current: selected && selected.to === to ? selected.order : 0,
      limited,
    });
    this.placeBar();
  }

  /** How far the bar reaches into the editor's scrolled area from its edge. */
  private coveredHeight(view: EditorView) {
    const bar = this.bar?.getBoundingClientRect();
    const { open, placement } = this.current.peek();
    if (!open || !bar?.height) return 0;
    const area = view.scrollDOM.getBoundingClientRect();
    return Math.max(0, placement === "top" ? bar.bottom - area.top : area.bottom - bar.top);
  }

  private placeBar() {
    const view = this.editor;
    if (!view || !this.bar || !this.current.peek().open) return;
    view.requestMeasure({
      key: this,
      read: () => this.placementFor(view),
      write: (placement) => {
        const state = this.current.peek();
        if (state.open) this.current.set({ ...state, placement });
      },
    });
  }

  /** The other edge when the bar covers the selected match there and would not at the other. */
  private placementFor(view: EditorView): FindEdge {
    const { placement } = this.current.peek();
    const { from, to, empty } = view.state.selection.main;
    if (!this.bar || empty) return placement;
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);
    if (!start || !end) return placement;
    // A match wholly left of the bar is never under it.
    if (Math.max(start.right, end.right) <= this.bar.getBoundingClientRect().left) return placement;
    const covered = this.coveredHeight(view);
    if (!covered) return placement;
    const area = view.scrollDOM.getBoundingClientRect();
    const top = Math.min(start.top, end.top);
    const bottom = Math.max(start.bottom, end.bottom);
    const underTop = top < area.top + covered && bottom > area.top;
    const underBottom = bottom > area.bottom - covered && top < area.bottom;
    if (placement === "top" && underTop && !underBottom) return "bottom";
    if (placement === "bottom" && underBottom && !underTop) return "top";
    return placement;
  }
}
