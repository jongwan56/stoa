/**
 * Find in the conversation. The find shortcut opens the Pane's find bar over the conversation's
 * top right while the Pane is shown and has the keyboard; the Host searches the whole conversation,
 * the matching message is brought into view (loading it first if the Pane does not hold it), and
 * its match is highlighted in the `warning` fill. Closing gives the keyboard back to the list.
 */

import {
  createConversationFind,
  type FindFailure,
  type FindState,
} from "@stoa/agent-core/conversation-search";
import { loadPaneHistory } from "@stoa/agent-core/host-runtime";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey, isFindKey } from "@stoa/agent-core/input-keyboard";
import { pageAround } from "@stoa/agent-core/native-history-plan";
import { overlayOpen } from "@stoa/agent-core/overlays";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import type { ConversationList } from "@stoa/agent-core/stream-viewport";
import type { StreamItem } from "@stoa/agent-core/transcript";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  readContext,
  Show,
  untrack,
} from "@stoa/view";
import { agentPaneCommands, ConversationCommandPane } from "../../agent-pane-commands";
import { Button } from "../controls/button";
import { PaneFind, type PaneFindHandle } from "../find/pane-find";
import { createFindReveal } from "./find-reveal";

/** What the bar says: the search in progress, the current match of how many, or none. */
function describe({ status, query, occurrence, count }: FindState): string {
  if (status === "searching") return text("paneFind.searching");
  if (status === "moving") return text("paneFind.loading");
  if (status === "failed") return text("paneFind.failed");
  if (!query.trim()) return "";
  if (count === 0) return text("paneFind.noMatches");
  return text("paneFind.position", { current: occurrence + 1, total: count });
}

let finds = 0;

export interface ChatFindProps {
  agentId: Accessor<string>;
  serverId: Accessor<string>;
  /** The conversation's history epoch; a search over another one fails. */
  epoch: Accessor<string | null>;
  items: Accessor<StreamItem[]>;
  model: PaneModel | null;
  /** The Pane is shown; a hidden one closes its find. */
  shown: Accessor<boolean>;
  /** The Pane has the keyboard, so the shortcut is its. */
  interactive: Accessor<boolean>;
  viewport(): ConversationList | null;
  /** Shows a message the Pane holds but the list does not show; false if it could not. */
  showHeld(messageId: string): boolean;
  isMessageShown(messageId: string): boolean;
  /** The conversation, given the message find has selected. */
  children(selected: Accessor<string | null>): Child;
}

export function ChatFind(props: ChatFindProps): Child {
  let surface: HTMLDivElement | undefined;
  let bar: PaneFindHandle | undefined;
  const highlight = `stoa-chat-find-${++finds}`;
  const matches = createFindReveal({
    root: () => surface ?? null,
    list: props.viewport,
    isMessageShown: props.isMessageShown,
    showHeld: props.showHeld,
    highlight,
  });
  // Another agent or Host gets a find of its own; the one it replaces closes.
  const find = computed(() => {
    const agentId = props.agentId();
    const serverId = props.serverId();
    return createConversationFind({
      search(query, cursor) {
        const client = props.model?.client.peek();
        return client
          ? client.searchAgentTimeline({ agentId, query, cursor })
          : Promise.reject(new Error("Host disconnected"));
      },
      load: (epoch, seq) => loadPaneHistory(serverId, pageAround({ epoch, seq })),
      reveal: matches.reveal,
      clear: matches.clear,
    });
  });
  const state = computed(() => find().state());
  effect(() => {
    const current = find();
    onCleanup(() => untrack(() => current.close()));
  });
  effect(() => {
    const current = find();
    const items = props.items();
    const epoch = props.epoch();
    untrack(() => current.history(epoch, items));
  });
  effect(() => {
    if (!props.shown()) untrack(find).close();
  });

  const openFind = () => {
    untrack(find).open();
    bar?.focus();
  };
  const paneId = readContext(ConversationCommandPane);
  if (paneId)
    agentPaneCommands(
      paneId,
      (command) => {
        if (command === "search") openFind();
      },
      () => props.shown() && props.interactive(),
    );

  const shortcut = (event: KeyboardEvent) => {
    if (event.defaultPrevented || overlayOpen() || isComposingKey(event)) return;
    if (!isFindKey(event, onMac())) return;
    event.preventDefault();
    openFind();
  };
  effect(() => {
    if (!props.shown() || !props.interactive()) return;
    // Capture, ahead of the Composer, which keeps its bubbling keys to itself.
    document.addEventListener("keydown", shortcut, { capture: true });
    onCleanup(() => document.removeEventListener("keydown", shortcut, { capture: true }));
  });

  const selected = computed(() => state().selected);
  const failure = computed(() => state().failure);
  const close = () => {
    untrack(find).close();
    props.viewport()?.focus();
  };

  return (
    <div
      ref={(element: HTMLDivElement) => {
        surface = element;
      }}
      class="relative flex min-h-0 flex-1 outline-none"
      tabIndex={-1}
    >
      <style>{`::highlight(${highlight}) { background-color: var(--warning); color: var(--surface); }`}</style>
      {props.children(selected)}
      <Show when={() => state().open}>
        <div data-chat-find-widget="true" class="absolute top-2 right-3 z-10 max-w-full">
          <PaneFind
            query={() => state().query}
            status={() => describe(state())}
            canNavigate={() => state().status === "settled" && state().count > 0}
            onQueryChange={(query) => untrack(find).search(query)}
            onNext={() => untrack(find).next()}
            onPrevious={() => untrack(find).previous()}
            onClose={close}
            handle={(handle) => {
              bar = handle;
              onCleanup(() => {
                if (bar === handle) bar = undefined;
              });
            }}
          />
          <Show when={failure}>
            {(reason: Accessor<FindFailure>) => (
              <div class="flex items-center bg-field p-2">
                <span class="flex-1 text-caption text-foreground">
                  {() => text(`paneFind.${reason()}Failure`)}
                </span>
                <Button variant="ghost" size="sm" onPress={() => untrack(find).retry()}>
                  {text("paneFind.retry")}
                </Button>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
