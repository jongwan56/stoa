import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey, isFindKey } from "@stoa/agent-core/input-keyboard";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import { type Child, effect, type MaybeAccessor, read, Show, signal, untrack } from "@stoa/view";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, X } from "@/ui/icons";
import { Input } from "@/ui/input";
import { Button } from "../controls/button";
import { ICON_BUTTON_GLYPH_SIZE, iconButtonFrameSize } from "../controls/icon-button";
import { ToolbarButton } from "../controls/pane-toolbar";

/** What a caller can do to an open find bar. */
export interface PaneFindHandle {
  /** Puts the cursor back in the search words, all of them selected. */
  focus(): void;
}

/** What replacing matches needs, when the searched text can change. */
export interface FindReplace {
  value: string;
  onChange(value: string): void;
  onReplace(): void;
  onReplaceAll(): void;
}

export interface PaneFindProps {
  query: MaybeAccessor<string>;
  /** How many matches there are and which one is current, as the bar says it. */
  status: MaybeAccessor<string>;
  canNavigate: MaybeAccessor<boolean>;
  onQueryChange(value: string): void;
  onNext(): void;
  onPrevious(): void;
  onClose(): void;
  replace?: MaybeAccessor<FindReplace | undefined>;
  /** Receives the bar's handle once it is drawn. */
  handle?: (handle: PaneFindHandle) => void;
}

/**
 * A field of the bar on the field fill, taking the surface and the focus ring while it holds focus.
 * The browser owns what is typed: the field is set from `value` only when they differ, so the words
 * stay as typed while the search catches up.
 */
function FindField(props: {
  name: string;
  value: () => string;
  height: () => number;
  onChange(value: string): void;
  field?: (input: HTMLInputElement) => void;
  children?: Child;
}): Child {
  return (
    <div
      class="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-field px-2 focus-within:bg-surface focus-within:shadow-focus-ring"
      style={() => ({ "min-height": `${props.height()}px` })}
    >
      <Input
        ref={(input) => {
          input.value = untrack(props.value);
          effect(() => {
            const value = props.value();
            if (input.value !== value) input.value = value;
          });
          props.field?.(input);
        }}
        aria-label={props.name}
        placeholder={props.name}
        autocapitalize="none"
        autocorrect="off"
        spellcheck={false}
        enterkeyhint="search"
        class="h-auto min-w-0 flex-1 border-0 bg-transparent px-0 py-0 shadow-none hover:bg-transparent focus-visible:border-0 focus-visible:bg-transparent focus-visible:shadow-none"
        onInput={(event) => props.onChange(event.currentTarget.value)}
        onFocus={(event) => event.currentTarget.select()}
      />
      {props.children}
    </div>
  );
}

/**
 * The find bar of a Pane, shared by files and the conversation: the search words and how many
 * matches, previous, next and close, and where the text can change, a toggle opening a second line
 * to replace the current match or all of them. In a field, Enter goes to the next match and
 * Shift+Enter to the previous; Escape closes the bar and the find shortcut selects the search words
 * again. Keys that compose a character (IME) are left to the field.
 */
export function PaneFind(props: PaneFindProps): Child {
  const replacing = signal(false);
  const replace = () => read(props.replace);
  const canNavigate = () => read(props.canNavigate);
  const square = () => iconButtonFrameSize(isNarrowWindow());
  const height = () => Math.max(28, square());
  let search: HTMLInputElement | undefined;
  const focus = () => {
    search?.focus();
    search?.select();
  };
  props.handle?.({ focus });

  const keys = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKey(event)) return;
    const inField = event.target instanceof HTMLInputElement;
    let action: (() => void) | undefined;
    if (event.key === "Escape") action = () => props.onClose();
    else if (isFindKey(event, onMac())) action = focus;
    else if (inField && event.key === "Enter")
      action = event.shiftKey ? () => props.onPrevious() : () => props.onNext();
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: the bar is the Pane's own frame, not a form
    <div
      role="group"
      aria-label={text("paneFind.title")}
      class="flex w-[340px] max-w-full gap-1 rounded-2xl bg-popover p-1 shadow-layer-popover"
      onKeyDown={keys}
    >
      <Show when={() => Boolean(replace())}>
        <div
          class="grid shrink-0 place-items-center"
          style={() => ({ width: `${square()}px`, height: `${height()}px` })}
        >
          <ToolbarButton
            label={text("paneFind.toggleReplace")}
            aria-expanded={replacing}
            onPress={() => replacing.update((open) => !open)}
          >
            {() =>
              replacing() ? (
                <ChevronDown size={ICON_BUTTON_GLYPH_SIZE} />
              ) : (
                <ChevronRight size={ICON_BUTTON_GLYPH_SIZE} />
              )
            }
          </ToolbarButton>
        </div>
      </Show>
      <div class="grid min-w-0 flex-1 gap-1">
        <div class="flex items-center gap-1">
          <FindField
            name={text("paneFind.placeholder")}
            value={() => read(props.query)}
            height={height}
            onChange={(value) => props.onQueryChange(value)}
            field={(input) => {
              search = input;
              // Opening the bar puts the cursor in it, as soon as it is on the page.
              queueMicrotask(() => {
                if (input.isConnected) input.focus();
              });
            }}
          >
            <span
              role="status"
              aria-label={text("paneFind.matches")}
              aria-live="polite"
              class="shrink-0 text-meta text-muted-foreground"
            >
              {() => read(props.status)}
            </span>
          </FindField>
          <ToolbarButton
            label={text("paneFind.previous")}
            disabled={() => !canNavigate()}
            onPress={() => props.onPrevious()}
          >
            <ArrowUp size={ICON_BUTTON_GLYPH_SIZE} />
          </ToolbarButton>
          <ToolbarButton
            label={text("paneFind.next")}
            disabled={() => !canNavigate()}
            onPress={() => props.onNext()}
          >
            <ArrowDown size={ICON_BUTTON_GLYPH_SIZE} />
          </ToolbarButton>
          <ToolbarButton label={text("paneFind.close")} onPress={() => props.onClose()}>
            <X size={ICON_BUTTON_GLYPH_SIZE} />
          </ToolbarButton>
        </div>
        <Show when={() => replacing() && Boolean(replace())}>
          <div class="flex items-center gap-1">
            <FindField
              name={text("paneFind.replaceWith")}
              value={() => replace()?.value ?? ""}
              height={height}
              onChange={(value) => untrack(replace)?.onChange(value)}
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={() => !canNavigate()}
              onPress={() => untrack(replace)?.onReplace()}
            >
              {text("paneFind.replace")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={() => !canNavigate()}
              onPress={() => untrack(replace)?.onReplaceAll()}
            >
              {text("paneFind.replaceAll")}
            </Button>
          </div>
        </Show>
      </div>
    </div>
  );
}
