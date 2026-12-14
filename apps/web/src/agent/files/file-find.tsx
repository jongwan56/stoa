import type { EditorView } from "@codemirror/view";
import type { EditorFind, EditorFindState } from "@stoa/agent-core/file-search";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey, isFindKey } from "@stoa/agent-core/input-keyboard";
import { overlayOpen } from "@stoa/agent-core/overlays";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import { type Accessor, type Child, effect, onCleanup, Show } from "@stoa/view";
import { PaneFind, type PaneFindHandle } from "../find/pane-find";

/** What the bar says of the matches: none, how many, or which of how many is selected. */
function matchesSaid({ query, total, limited, current }: EditorFindState): string {
  if (!query) return "";
  if (total === 0) return text("paneFind.noMatches");
  const count = limited ? `${total}+` : String(total);
  return current
    ? text("paneFind.position", { current, total: count })
    : text("paneFind.total", { total: count });
}

/**
 * The find bar over a file's editor. While `listening`, the Pane's find shortcut opens it (unless
 * an IME is composing, another layer is open, or something already took the key) and puts the
 * cursor in its search words. It sits on the edge {@link EditorFind} picks, and offers replacing
 * only where the text can change.
 */
export function FileFind(props: {
  model: EditorFind;
  editor: () => EditorView | null;
  listening: Accessor<boolean>;
}): Child {
  const { model } = props;
  const state = model.state;
  let bar: PaneFindHandle | undefined;

  const shortcut = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKey(event) || overlayOpen()) return;
    if (!isFindKey(event, onMac())) return;
    event.preventDefault();
    model.open(props.editor());
    bar?.focus();
  };
  effect(() => {
    if (!props.listening()) return;
    document.addEventListener("keydown", shortcut);
    onCleanup(() => document.removeEventListener("keydown", shortcut));
  });

  return (
    <Show when={() => state().open}>
      <div
        class={() =>
          `pointer-events-none absolute inset-x-2 z-[1] flex justify-end ${
            state().placement === "top" ? "top-2" : "bottom-2"
          }`
        }
      >
        <div
          class="pointer-events-auto max-w-full"
          ref={(element) => {
            model.setBar(element);
            onCleanup(() => {
              bar = undefined;
              model.setBar(null);
            });
          }}
        >
          <PaneFind
            query={() => state().query}
            status={() => matchesSaid(state())}
            canNavigate={() => state().total > 0}
            onQueryChange={model.searchFor}
            onNext={model.forward}
            onPrevious={model.back}
            onClose={model.close}
            replace={() =>
              state().readOnly
                ? undefined
                : {
                    value: state().replacement,
                    onChange: model.replaceBy,
                    onReplace: model.replaceOne,
                    onReplaceAll: model.replaceEvery,
                  }
            }
            handle={(handle) => {
              bar = handle;
            }}
          />
        </div>
      </div>
    </Show>
  );
}
