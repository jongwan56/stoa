/**
 * The person's Assistant on the current Host: Stoa's own companion, outside every Agent Pane, that
 * answers about the Host's Panes and acts on them for the person, in a chat. It is a side panel on
 * the window tone, as the rail is, and folds away as the rail does: the desktop docks it as the
 * shell's last column, its title on the Tab header's line; compact screens slide it in from the
 * right edge.
 */
import { agentText } from "@stoa/agent-core/agent-text";
import { appAddress } from "@stoa/agent-core/external-link";
import {
  type Child,
  computed,
  effect,
  For,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { locale, text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { drawerHeaderActionClass } from "@/ui/drawer";
import { IconButton } from "@/ui/icon-button";
import {
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  History,
  LoaderCircle,
  Mic,
  MicOff,
  PanelRightClose,
  PhoneOff,
  Sparkles,
  Square,
  SquarePen,
} from "@/ui/icons";
import { Textarea } from "@/ui/textarea";
import { type DocumentLinks, MarkdownDocument } from "../agent/markdown/document";
import {
  actOnConversation,
  type ConversationView,
  conversationHistory,
  conversationView,
  EMPTY_CONVERSATION,
  hostConversationAgents,
  loadConversation,
  loadConversationAgents,
  openConversation,
} from "../conversation";
import { endVoice, localVoice, startVoice, toggleMute } from "../conversation-voice";
import type {
  ConversationAgent,
  ConversationEntry,
  ConversationSummary,
  ConversationView as Screen,
} from "../generated/v3-http-api.schema";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { reportLinkError } from "../host-preview";
import { openAppLink, openExternalUrl } from "../native-bridge";
import { reloadRequired } from "../protocol-guard";
import { agentToStart } from "../workspace-shell/item-commands";
import { AgentChoiceControls } from "./agent-choice";
import { dayLabel } from "./day-label";
import { AppLinkMenuItems, CopyLinkMenuItem } from "./link-menu";

/** What Stoa calls the companion wherever a person meets it. */
export const ASSISTANT_NAME = text("conversation.assistantName");

const FIELD_MAX_HEIGHT = 160;
/** Entries further apart than this start a new group with its own time. */
const GROUP_GAP_MS = 5 * 60_000;
const timeFormat = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });

/** Ways to start, sent as they are when pressed. */
const SUGGESTIONS = [
  text("conversation.suggestions.openPanes"),
  text("conversation.suggestions.waitingPanes"),
  text("conversation.suggestions.currentPane"),
];

const PANE_LINK = /^stoa-pane:([0-9a-f-]{36})$/i;
const PANE_LINK_MARKDOWN = /\[([^\]\n]*)\]\(stoa-pane:([0-9a-f-]{36})\)/gi;

/** The companion names a Pane as `[title](stoa-pane:<id>)`. A Pane this screen does not know
 * (closed, or a mistaken ID) stays as its title in plain text. */
export function withPaneLinks(markdown: string, knownPane: (paneId: string) => boolean) {
  return markdown.replace(PANE_LINK_MARKDOWN, (link, title: string, paneId: string) =>
    knownPane(paneId) ? link : title,
  );
}

const OUTSIDE_LINK = /^(https?|mailto):/i;

/** Answers' links: a Pane link opens that Pane; a web, app or mail address opens outside, and anything
 * else draws as text that copies its address. No Pane sends these links, so none has a browser
 * Pane to open beside. */
function answerLinks(onShowPane: (paneId: string) => void): DocumentLinks {
  return {
    press: (event) => {
      const pane = PANE_LINK.exec(event.url);
      if (pane?.[1]) onShowPane(pane[1]);
      else if (OUTSIDE_LINK.test(event.url)) void openExternalUrl(event.url).catch(reportLinkError);
      else if (appAddress(event.url)) void openAppLink(event.url).catch(reportLinkError);
    },
    view: (url) =>
      PANE_LINK.test(url) || OUTSIDE_LINK.test(url)
        ? { inert: false, menu: null }
        : appAddress(url)
          ? {
              inert: false,
              controlled: true,
              menu: () => (
                <AppLinkMenuItems
                  address={() => url}
                  open={() => void openAppLink(url).catch(reportLinkError)}
                />
              ),
            }
          : { inert: true, menu: () => <CopyLinkMenuItem address={() => url} /> },
    file: () => ({ path: () => null, hover: () => {} }),
  };
}

export function ConversationPanel(props: {
  /** The Host whose conversation this is: the current Workspace's. */
  daemon: MaybeAccessor<DaemonProjection | null>;
  /** Whether the panel is on screen; it reads the conversation when it first is. */
  open: MaybeAccessor<boolean>;
  /** `dock` is the desktop's column, its title line beside the Tab header; `sheet` is the compact
   * screen's side Drawer. */
  layout: "dock" | "sheet";
  onClose: () => void;
  /** Shows a Pane an activity or an answer's link names. */
  onShowPane: (paneId: string) => void;
  onOpenHostSettings: (hostId: string) => void;
  /** What this device shows on the Host, sent with each message so "this" means something. */
  screen?: MaybeAccessor<Screen | null>;
  /** Whether a Pane an answer links to is one this screen can show. */
  knownPane?: (paneId: string) => boolean;
  /** Sends, stops or starts a new conversation; defaults to the Server API. */
  act?: typeof actOnConversation;
  /** Lists and opens earlier conversations; defaults to the Server API. */
  history?: typeof conversationHistory;
  openEarlier?: typeof openConversation;
  /** Lists the agents a conversation can run on; defaults to the Server API. */
  loadAgents?: typeof loadConversationAgents;
}): Child {
  const act = props.act ?? actOnConversation;
  const loadAgents = props.loadAgents ?? loadConversationAgents;
  const listHistory = props.history ?? conversationHistory;
  const openHistory = props.openEarlier ?? openConversation;
  const links = answerLinks((paneId) => props.onShowPane(paneId));
  const knownPane = (paneId: string) => props.knownPane?.(paneId) ?? false;
  const screen = () => read(props.screen) ?? null;
  const daemon = () => read(props.daemon);
  const daemonId = computed(() => daemon()?.id ?? null);
  const online = () => daemon()?.status === "online" && !daemon()?.sleeping;
  const view = computed<ConversationView>(() => {
    const id = daemonId();
    return id ? conversationView(id)() : EMPTY_CONVERSATION;
  });
  const draft = signal("");
  /** The history list shown in place of the chat, while it is. */
  const history = signal<HistoryList | null>(null);
  let field: HTMLTextAreaElement | undefined;
  let list: HTMLElement | undefined;

  /** The agents a conversation can run on this Host, read when the panel first shows it. */
  // Read while shown and the Host is online, so a list that failed while it was away is read again.
  const agents = hostConversationAgents(daemonId, () => read(props.open) && online(), loadAgents);
  /** The Host has neither Codex nor Claude Code for the Assistant. */
  const noAgent = () => {
    const listed = agents();
    return listed.status === "ready" && listed.entries.length === 0;
  };
  /** The conversation has begun, so its agent, model and effort are fixed. */
  const started = () => view().entries.length > 0;
  /** What the person picked for the conversation before it began. */
  const picked = signal<ConversationAgent | null>(null);
  /** Which conversation is shown, by Host: a pick stays with it through sends that fail. */
  const shownConversation = computed(() => `${daemonId()} ${view().conversationId}`);
  effect(() => {
    shownConversation();
    untrack(() => picked.set(null));
  });
  /**
   * The conversation's agent. Before it begins it is the person's pick, else the one it inherited
   * from the conversation before, else, for a person's first, the agent a new Agent Pane starts as
   * on this Host (the agent last chosen for one, else the Host's first) with that agent's default
   * model and effort. Its first message or voice takes it, and from then it is the one the Host
   * fixed.
   */
  const shownAgent = computed(
    (): ConversationAgent | null => {
      if (started()) return view().agent;
      const agent = picked() ?? view().agent;
      const listed = agents();
      if (listed.status !== "ready") return agent;
      // Only an agent the Host offers now: an inherited one it has turned off gives way.
      const offered = listed.entries.filter((entry) => entry.status === "ready");
      if (agent && offered.some((entry) => entry.provider === agent.provider)) return agent;
      const first = agentToStart(offered.map((entry) => ({ id: entry.provider })));
      return first ? { provider: first.id } : null;
    },
    {
      equals: (a, b) =>
        a?.provider === b?.provider && a?.model === b?.model && a?.effort === b?.effort,
    },
  );
  /** Voice is Codex's realtime, offered in a Codex conversation. */
  const voiceOffered = () => shownAgent()?.provider === "codex";
  const chosen = () => shownAgent() !== null;
  /** What a message or voice tells the Host of the agent: the choice, until the conversation
   * has begun. */
  const choice = () => {
    const agent = untrack(shownAgent);
    return untrack(started) || !agent ? {} : { agent };
  };
  const agentsError = () => {
    const listed = agents();
    return listed.status === "failed" ? listed.error : null;
  };
  // Read when first shown, and again when the Host comes back after a read that could not reach it.
  effect(() => {
    const id = daemonId();
    if (!id || !read(props.open) || !online()) return;
    untrack(() => {
      if (!conversationView(id).peek().loaded) void loadConversation(id);
    });
  });
  // Another Host's history is not this one's.
  effect(() => {
    daemonId();
    untrack(() => history.set(null));
  });

  // Follow new text while the reader is at the end of the list.
  let following = true;
  effect(() => {
    view().entries;
    history();
    if (!list || !following) return;
    const element = list;
    queueMicrotask(() => {
      element.scrollTop = element.scrollHeight;
    });
  });

  const fitField = () => {
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, FIELD_MAX_HEIGHT)}px`;
  };
  /** A message waits for the conversation as the Host has it, so it knows whether it begins it,
   * and a first one for the agents the Host offers, so its choice is one the Host has. */
  const agentsKnown = () => view().loaded && (started() || agents().status === "ready");
  const ready = () =>
    !reloadRequired() &&
    Boolean(daemonId()) &&
    online() &&
    agentsKnown() &&
    chosen() &&
    !view().running &&
    !view().pending;
  const canSend = () => ready() && draft().trim() !== "";

  const sendText = async (text: string) => {
    const id = daemonId();
    if (!id || !ready() || text === "") return false;
    following = true;
    const shown = untrack(screen);
    return act(id, { type: "send", text, ...(shown ? { view: shown } : {}), ...choice() });
  };
  const send = async () => {
    if (!canSend()) return;
    const sent = draft();
    // Only what was sent leaves the field: text typed while it was on its way stays.
    if ((await sendText(sent.trim())) && draft() === sent) {
      draft.set("");
      if (field) {
        field.value = "";
        fitField();
      }
    }
  };
  const stop = () => {
    const id = daemonId();
    if (id) void act(id, { type: "stop" });
  };
  const startNew = async () => {
    const id = daemonId();
    if (!id) return;
    if (await act(id, { type: "clear" })) {
      history.set(null);
      field?.focus();
    }
  };
  const toggleHistory = async () => {
    const id = daemonId();
    if (!id) return;
    if (history()) {
      history.set(null);
      return;
    }
    // Only this request's list may fill it: the person may close it, or change Host, meanwhile.
    const asked: HistoryList = { items: null, error: null };
    history.set(asked);
    try {
      const items = await listHistory(id);
      history.update((shown) => (shown === asked ? { items, error: null } : shown));
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : String(reason);
      history.update((shown) => (shown === asked ? { items: null, error } : shown));
    }
  };
  const openEarlier = async (conversationId: string) => {
    const id = daemonId();
    if (!id) return;
    following = true;
    if (conversationId === view().conversationId || (await openHistory(id, conversationId)))
      history.set(null);
  };
  /** This device's voice, when it is in this Host's conversation. */
  const voice = computed(() => {
    const local = localVoice();
    return local.phase !== "idle" && local.daemonId === daemonId() ? local : null;
  });
  /** The conversation's voice is on another of the person's devices. */
  const voiceElsewhere = computed(() => {
    const held = view().voice;
    return Boolean(held) && held?.sessionId !== voice()?.sessionId;
  });
  const voiceError = computed(() => {
    const local = localVoice();
    return local.phase === "idle" && local.daemonId === daemonId() ? local.error : null;
  });
  const talk = () => {
    const id = daemonId();
    if (id && online() && untrack(agentsKnown))
      void startVoice(id, untrack(screen), choice().agent);
  };
  const lastId = computed(() => view().entries.at(-1)?.id ?? null);
  const waiting = computed(() => view().running && view().entries.at(-1)?.role !== "assistant");
  /** Where each entry sits in its run: day headings, avatars and times go with runs. */
  const places = computed(() => entryPlaces(view().entries));
  const docked = props.layout === "dock";

  const header = (
    <header
      class={cn(
        "conversation-header flex shrink-0 items-center gap-1",
        // The compact Drawer's head matches the Workspace drawer's across the screen: 8px outer
        // action inset, 16px leading title inset, and 48px actions with 20px icons.
        docked ? "h-11 pr-0 pl-1" : "py-2 pr-2 pl-4",
      )}
      data-tauri-drag-region={docked ? "deep" : undefined}
    >
      <div class={cn("min-w-0 flex-1", docked ? "flex items-baseline gap-2" : "grid")}>
        <strong class={cn("shrink-0 font-semibold", docked ? "text-control" : "text-title")}>
          {ASSISTANT_NAME}
        </strong>
        <small class="min-w-0 overflow-hidden text-caption text-ellipsis whitespace-nowrap text-muted-foreground">
          {() => daemon()?.name ?? text("conversation.noHost")}
        </small>
      </div>
      <IconButton
        label={text("conversation.history")}
        tooltip
        class={docked ? undefined : drawerHeaderActionClass}
        aria-pressed={() => String(Boolean(history()))}
        disabled={() => !online() || !daemonId()}
        onClick={() => void toggleHistory()}
      >
        <History />
      </IconButton>
      <IconButton
        label={text("conversation.newConversation")}
        tooltip
        class={docked ? undefined : drawerHeaderActionClass}
        disabled={() => (view().entries.length === 0 && !history()) || view().pending || !online()}
        onClick={() => void startNew()}
      >
        <SquarePen />
      </IconButton>
      <IconButton
        label={text("conversation.hide")}
        tooltip
        class={docked ? undefined : drawerHeaderActionClass}
        onClick={props.onClose}
      >
        <PanelRightClose />
      </IconButton>
    </header>
  );

  /** The conversation's agent, model and effort, chosen in the empty chat before it begins: they
   * stay fixed from its first message or voice. */
  const agentChoice = () => {
    const id = daemonId();
    return untrack(() =>
      id ? (
        <div class="flex min-w-0 flex-col items-center gap-1">
          <Show when={() => agentsError()}>
            {(message) => (
              <Alert>{() => text("conversation.agentsFailed", { message: message() })}</Alert>
            )}
          </Show>
          <div
            class="flex min-w-0 flex-wrap items-center justify-center"
            data-testid="conversation-agent-controls"
          >
            <AgentChoiceControls
              daemonId={id}
              agents={agents}
              agent={shownAgent}
              disabled={() => !online()}
              reload={() => void loadAgents(id)}
              choose={(agent) => picked.set(agent)}
              failed={(message) =>
                conversationView(id).update((current) => ({ ...current, error: message }))
              }
            />
          </div>
        </div>
      ) : null,
    );
  };

  const chat = (
    <>
      <div
        ref={(element: HTMLElement) => {
          list = element;
        }}
        class="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-4 pb-2 [overscroll-behavior:contain]"
        onScroll={(event: Event) => {
          const element = event.currentTarget as HTMLElement;
          following = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
        }}
        aria-live="polite"
      >
        <Show when={() => (view().loaded && noAgent() ? daemonId() : null)}>
          {(id) => (
            <div
              class="m-auto flex max-w-72 flex-col items-center gap-3 py-6 text-center"
              data-testid="conversation-no-agent"
            >
              <Avatar size={40} />
              <p class="m-0 text-meta text-muted-foreground">{text("conversation.noAgent")}</p>
              <Button variant="outline" onClick={() => props.onOpenHostSettings(id())}>
                {text("conversation.openHostSettings")}
              </Button>
            </div>
          )}
        </Show>
        <Show
          when={() => view().loaded && !noAgent() && view().entries.length === 0 && !view().running}
        >
          <div class="m-auto flex max-w-80 flex-col items-center gap-3 py-6 text-center">
            <Avatar size={40} />
            <p class="m-0 text-meta text-muted-foreground">{text("conversation.emptyHint")}</p>
            {agentChoice}
            <div class="flex flex-col items-center gap-2">
              <For each={() => SUGGESTIONS} keyBy={(text) => text}>
                {(text) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    class="h-auto min-h-7 touch:min-h-(--size-touch-target) rounded-full py-1 text-left whitespace-normal"
                    disabled={() => !ready()}
                    onClick={() => void sendText(text())}
                  >
                    {text}
                  </Button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={() => read(props.open) && !view().loaded && !view().error}>
          <LoaderCircle class="m-auto size-5 animate-spin text-muted-foreground" />
        </Show>
        <For each={() => view().entries} keyBy={(entry) => entry.id}>
          {(entry) => (
            <Entry
              entry={entry}
              place={() => places().get(entry().id) ?? LONE}
              streaming={() => view().running && lastId() === entry().id}
              onShowPane={props.onShowPane}
              links={links}
              knownPane={knownPane}
            />
          )}
        </For>
        <Show when={waiting}>
          <div
            class="mt-3 flex items-start gap-2"
            role="status"
            aria-label={text("conversation.answering")}
          >
            <Avatar size={28} />
            <div class="flex h-9 items-center gap-1 rounded-2xl rounded-tl-md bg-field px-4">
              <span class="conversation-typing-dot size-1.5 rounded-full bg-muted-foreground" />
              <span class="conversation-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:150ms]" />
              <span class="conversation-typing-dot size-1.5 rounded-full bg-muted-foreground [animation-delay:300ms]" />
            </div>
          </div>
        </Show>
        <Show when={voiceError}>
          {(message) => (
            <Alert class="mt-3" data-testid="conversation-voice-error">
              {message}
            </Alert>
          )}
        </Show>
        <Show when={() => view().error}>
          {(message) => (
            <Alert class="mt-3" data-testid="conversation-error">
              {message}
            </Alert>
          )}
        </Show>
      </div>
      <Show when={voice}>
        {(live) => (
          <div
            class="mx-3 mb-1 flex shrink-0 items-center gap-2 rounded-xl bg-field py-1 pr-1 pl-3"
            data-testid="conversation-voice-bar"
          >
            {() =>
              live().phase === "connecting" ? (
                <LoaderCircle class="size-3.5 shrink-0 animate-spin text-muted-foreground" />
              ) : (
                <span class="size-2 shrink-0 animate-pulse rounded-full bg-primary" />
              )
            }
            <span class="min-w-0 flex-1 truncate text-meta" role="status">
              {() =>
                live().phase === "connecting"
                  ? text("conversation.voice.connecting")
                  : live().muted
                    ? text("conversation.voice.liveMuted")
                    : text("conversation.voice.live")
              }
            </span>
            <IconButton
              label={() =>
                live().muted ? text("conversation.voice.unmute") : text("conversation.voice.mute")
              }
              tooltip
              aria-pressed={() => String(live().muted)}
              disabled={() => live().phase !== "live"}
              onClick={toggleMute}
            >
              {() => (live().muted ? <MicOff /> : <Mic />)}
            </IconButton>
            <IconButton label={text("conversation.voice.end")} tooltip onClick={endVoice}>
              <PhoneOff />
            </IconButton>
          </div>
        )}
      </Show>
      <Show when={voiceElsewhere}>
        <div
          class="mx-3 mb-1 flex shrink-0 items-center gap-2 rounded-xl bg-field py-1 pr-1 pl-3"
          data-testid="conversation-voice-elsewhere"
        >
          <span class="min-w-0 flex-1 truncate text-meta text-muted-foreground" role="status">
            {text("conversation.voice.elsewhere")}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={() => !online() || Boolean(voice())}
            onClick={talk}
          >
            {text("conversation.voice.continueHere")}
          </Button>
        </div>
      </Show>
      <div class="shrink-0 px-3 pt-1 pb-3">
        <div class="flex items-end gap-1 rounded-3xl bg-field p-1 pl-3 transition-[background-color,box-shadow] duration-standard ease-standard focus-within:bg-surface focus-within:shadow-focus-ring">
          <Textarea
            ref={(element: HTMLTextAreaElement) => {
              field = element;
            }}
            rows={1}
            class="conversation-field max-h-40 min-h-9 flex-1 rounded-none border-0 bg-transparent px-0 hover:bg-transparent focus-visible:border-transparent focus-visible:bg-transparent focus-visible:shadow-none"
            placeholder={() =>
              !online()
                ? text("conversation.placeholder.offline")
                : !view().loaded
                  ? view().error
                    ? text("conversation.placeholder.loadFailed")
                    : text("conversation.placeholder.loading")
                  : agents().status === "loading" && !started()
                    ? text("conversation.placeholder.loadingAgents")
                    : text("conversation.placeholder.message")
            }
            aria-label={text("conversation.messageField")}
            disabled={() => !online() || noAgent()}
            onInput={(event: Event) => {
              draft.set((event.currentTarget as HTMLTextAreaElement).value);
              fitField();
            }}
            onKeyDown={(event: KeyboardEvent) => {
              // A hardware Enter sends; an on-screen keyboard's Enter (no `code`) adds a line.
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.isComposing &&
                event.code !== ""
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <Show when={() => !voice() && voiceOffered()}>
            <Button
              size="icon"
              variant="ghost"
              touch="reach"
              class="size-9 rounded-full text-muted-foreground"
              aria-label={text("conversation.voice.start")}
              disabled={() => !online() || !daemonId() || !agentsKnown()}
              onClick={talk}
            >
              <AudioLines />
            </Button>
          </Show>
          {() =>
            view().running ? (
              <Button
                size="icon"
                variant="secondary"
                touch="reach"
                class="size-9 rounded-full"
                aria-label={text("conversation.stop")}
                onClick={stop}
              >
                <Square class="size-3 fill-current" />
              </Button>
            ) : (
              <Button
                size="icon"
                touch="reach"
                class="size-9 rounded-full"
                aria-label={text("conversation.send")}
                disabled={() => !canSend()}
                onClick={() => void send()}
              >
                <ArrowUp />
              </Button>
            )
          }
        </div>
      </div>
    </>
  );

  const body = (
    <>
      <Show when={history}>
        {(shown) => (
          <HistoryView
            list={shown}
            current={() => view().conversationId}
            busy={() => view().pending}
            actionError={() => view().error}
            onOpen={(conversationId) => void openEarlier(conversationId)}
          />
        )}
      </Show>
      <div class={() => cn("flex min-h-0 flex-1 flex-col", history() && "hidden")}>{chat}</div>
    </>
  );

  return (
    <section
      class="conversation-panel flex h-full min-h-0 flex-col bg-background"
      aria-label={ASSISTANT_NAME}
      data-testid="conversation-panel"
      data-layout={props.layout}
    >
      {header}
      {body}
    </section>
  );
}

interface HistoryList {
  /** `null` while it is read. */
  items: ConversationSummary[] | null;
  error: string | null;
}

/** The person's conversations on this Host under day headings; pressing one continues it. */
function HistoryView(props: {
  list: () => HistoryList;
  current: () => string | null;
  busy: () => boolean;
  /** Why opening one, or starting anew, failed. */
  actionError: () => string | null;
  onOpen: (conversationId: string) => void;
}): Child {
  const groups = computed(() => {
    const today = new Date();
    const result: { label: string; items: ConversationSummary[] }[] = [];
    for (const item of props.list().items ?? []) {
      const label = dayLabel(new Date(item.lastAtMs), today);
      const last = result.at(-1);
      if (last?.label === label) last.items.push(item);
      else result.push({ label, items: [item] });
    }
    return result;
  });
  return (
    <nav
      class="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-2 pb-3 [overscroll-behavior:contain]"
      aria-label={text("conversation.history")}
      data-testid="conversation-history"
    >
      <Show when={() => props.list().items === null && !props.list().error}>
        <LoaderCircle class="m-auto size-5 animate-spin text-muted-foreground" />
      </Show>
      <Show when={() => props.list().error ?? props.actionError()}>
        {(message) => <Alert class="m-2">{message}</Alert>}
      </Show>
      <Show when={() => props.list().items?.length === 0}>
        <p class="m-auto text-meta text-muted-foreground">{text("conversation.noHistory")}</p>
      </Show>
      <For each={groups} keyBy={(group) => group.label}>
        {(group) => (
          <section class="flex flex-col">
            <h3 class="m-0 px-2 pt-3 pb-1 text-caption font-medium text-muted-foreground">
              {() => group().label}
            </h3>
            <For each={() => group().items} keyBy={(item) => item.id}>
              {(item) => {
                const current = () => props.current() === item().id;
                return (
                  <Button
                    variant="ghost"
                    class={() =>
                      cn(
                        "h-auto min-h-11 w-full justify-between gap-3 rounded-lg px-2 py-2 text-left font-normal",
                        current() && "bg-interactive-selected",
                      )
                    }
                    aria-current={() => (current() ? "true" : undefined)}
                    disabled={props.busy}
                    onClick={() => props.onOpen(item().id)}
                  >
                    <span class="min-w-0 flex-1 truncate text-ui">{() => item().title}</span>
                    <span class="shrink-0 text-caption text-muted-foreground">
                      {() => when(item().lastAtMs)}
                    </span>
                  </Button>
                );
              }}
            </For>
          </section>
        )}
      </For>
    </nav>
  );
}

/** A row's time: the time on its day heading's day. */
function when(atMs: number) {
  return timeFormat.format(new Date(atMs));
}

/** The companion's face beside its answers: a Lucide sign, since the brand mark stays off
 * messages. */
function Avatar(props: { size: number }): Child {
  return (
    <span
      class="grid shrink-0 place-items-center rounded-full bg-[var(--brand-surface)] text-primary"
      style={{ width: `${props.size}px`, height: `${props.size}px` }}
      aria-hidden="true"
    >
      <Sparkles style={{ width: `${props.size / 2}px`, height: `${props.size / 2}px` }} />
    </span>
  );
}

/** Where an entry sits: under a new day heading, first or last of a run by the same writer. */
interface EntryPlace {
  /** The conversation's first entry, at the top of the list. */
  top: boolean;
  day: string | null;
  first: boolean;
  last: boolean;
}

const LONE: EntryPlace = { top: false, day: null, first: true, last: true };

function entryPlaces(entries: readonly ConversationEntry[]) {
  const today = new Date();
  const places = new Map<string, EntryPlace>();
  const joins = (a: ConversationEntry | undefined, b: ConversationEntry | undefined) =>
    Boolean(a && b) &&
    a?.role === b?.role &&
    a?.role !== "activity" &&
    Math.abs((b?.atMs ?? 0) - (a?.atMs ?? 0)) < GROUP_GAP_MS;
  let lastDay: string | null = null;
  entries.forEach((entry, index) => {
    const day = dayLabel(new Date(entry.atMs), today);
    const newDay = day !== lastDay;
    lastDay = day;
    const next = entries[index + 1];
    const nextDay = next ? dayLabel(new Date(next.atMs), today) : null;
    places.set(entry.id, {
      top: index === 0,
      day: newDay ? day : null,
      first: newDay || !joins(entries[index - 1], entry),
      last: nextDay !== day || !joins(entry, next),
    });
  });
  return places;
}

/** A dot on the conversation's entry points while this device talks in it, since voice goes on
 * with the panel closed. */
export function VoiceLiveMark(): Child {
  return (
    <Show when={() => localVoice().phase !== "idle"}>
      <span
        class="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
        data-testid="conversation-voice-live"
      />
    </Show>
  );
}

/** The entry points' name, which says when this device is talking in the conversation. */
export const conversationEntryLabel = () =>
  localVoice().phase === "idle" ? text("conversation.open") : text("conversation.openInVoice");

function Entry(props: {
  entry: () => ConversationEntry;
  place: () => EntryPlace;
  streaming: () => boolean;
  onShowPane: (paneId: string) => void;
  links: DocumentLinks;
  knownPane: (paneId: string) => boolean;
}): Child {
  const role = untrack(props.entry).role;
  const day = () => {
    const label = props.place().day;
    return label ? (
      <div class={() => cn("mb-1 flex justify-center", !props.place().top && "mt-4")}>
        <span class="text-caption text-muted-foreground">{label}</span>
      </div>
    ) : null;
  };
  const gap = () => (props.place().first ? "mt-3" : "mt-1");
  const time = () =>
    props.place().last ? (
      <time
        class="shrink-0 text-caption text-muted-foreground tabular-nums"
        dateTime={new Date(props.entry().atMs).toISOString()}
      >
        {timeFormat.format(new Date(props.entry().atMs))}
      </time>
    ) : null;
  const spoken = () =>
    props.entry().spoken ? (
      <Mic
        class="mb-1 size-3 shrink-0 text-muted-foreground"
        aria-label={text("conversation.spoken")}
      />
    ) : null;
  if (role === "user")
    return (
      <div class="flex flex-col">
        {day}
        <div class={() => cn("flex items-end justify-end gap-2 pl-8", gap())} data-role="user">
          {time}
          {spoken}
          <div
            class={() =>
              cn(
                "min-w-0 rounded-2xl bg-primary px-4 py-2 text-ui break-keep whitespace-pre-wrap text-primary-foreground select-text [overflow-wrap:anywhere]",
                props.place().last && "rounded-br-md",
              )
            }
          >
            {() => props.entry().text}
          </div>
        </div>
      </div>
    );
  if (role === "activity")
    return (
      <div class="flex flex-col">
        {day}
        <div class="mt-3 flex min-w-0 justify-center px-4" data-role="activity">
          {() => {
            const { paneId, text: said, textText } = props.entry();
            // What the companion did, in this page's language when it is the Host's sentence.
            const done = agentText(textText, said);
            return paneId ? (
              <Button
                variant="ghost"
                size="xs"
                class="h-auto min-h-6 max-w-full rounded-full bg-field px-3 py-1 text-center text-caption font-normal whitespace-normal text-muted-foreground"
                onClick={() => props.onShowPane(paneId)}
              >
                <span class="min-w-0 [overflow-wrap:anywhere]">{done}</span>
                <ArrowUpRight class="size-3 shrink-0" />
              </Button>
            ) : (
              <span class="min-w-0 rounded-full bg-field px-3 py-1 text-center text-caption text-muted-foreground [overflow-wrap:anywhere]">
                {done}
              </span>
            );
          }}
        </div>
      </div>
    );
  return (
    <div class="flex flex-col">
      {day}
      <div class={() => cn("flex min-w-0 items-start gap-2", gap())} data-role="assistant">
        {() => (props.place().first ? <Avatar size={28} /> : <span class="w-7 shrink-0" />)}
        <div class="flex min-w-0 flex-1 items-end gap-2">
          <div
            class={() =>
              cn(
                "conversation-answer min-w-0 rounded-2xl bg-field px-4 py-2 break-keep [overflow-wrap:anywhere]",
                props.place().first && "rounded-tl-md",
              )
            }
          >
            <MarkdownDocument
              markdown={() => withPaneLinks(props.entry().text, props.knownPane)}
              linkRecognition={() => ({})}
              muted={() => false}
              selectable={() => true}
              streaming={props.streaming}
              links={props.links}
              onImagePress={(event) => void openExternalUrl(event.url)}
            />
          </div>
          {spoken}
          {time}
        </div>
      </div>
    </div>
  );
}
