import { isOmittedImage } from "@stoa/agent-core/attachment-store";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { formatMessageTimestamp } from "@stoa/agent-core/display-time";
import { text } from "@stoa/agent-core/i18n/text";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { type RewindMode, rewindAgent, rewindsMessages } from "@stoa/agent-core/rewind";
import { findServices } from "@stoa/agent-core/services";
import type { Toaster } from "@stoa/agent-core/toast";
import type { UserMessageItem, UserMessageItemSender } from "@stoa/agent-core/transcript";
import { createMessageFolds, type MessageFolds } from "@stoa/agent-core/user-row-disclosure";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import {
  type Accessor,
  type Child,
  computed,
  createContext,
  For,
  onCleanup,
  readContext,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { mediaQuery } from "@/ui/media";
import {
  OmittedImagePill,
  SentAttachmentPill,
  SentImagePill,
} from "../attachments/sent-attachments";
import { Button } from "../controls/button";
import { HostProviderMark } from "../icons/provider-icon";
import { RewindRestore } from "../panels/rewind-restore";
import { CopyButton } from "./copy-button";
import { disclosureHold } from "./disclosure";
import { RewindMenu } from "./history-menus";

/** Which long messages the reader opened, for the agent whose conversation the rows are in. */
export const MessageFoldsContext = createContext<Accessor<MessageFolds> | null>(
  null,
  "message-folds",
);

/** How tall a message is drawn before it folds. */
const PREVIEW_HEIGHT = 240;
/** The folded end fades into the bubble over its last 48px. */
const FOLDED_FADE = "linear-gradient(to bottom, #000 calc(100% - 48px), transparent)";

const finePointer = () => mediaQuery("(hover: hover) and (pointer: fine)")();

/**
 * The message's contents, folded at the preview height when taller, with Show more under them to read
 * the rest and Show less to fold them again. The conversation holds the button where it was pressed while
 * the message grows or shrinks above it.
 */
function Preview(props: { id: Accessor<string>; children: Child }): Child {
  const own = createMessageFolds();
  const shared = readContext(MessageFoldsContext);
  const folds = () => shared?.() ?? own;
  const hold = disclosureHold();
  const open = computed(() => folds().isOpen(props.id()));
  const tall = signal(false);
  const folded = () => tall() && !open();
  const watch = (body: HTMLElement) => {
    const observer = new ResizeObserver(() => tall.set(body.offsetHeight > PREVIEW_HEIGHT));
    observer.observe(body);
    onCleanup(() => observer.disconnect());
  };
  const toggle = () =>
    untrack(() => {
      const [current, id] = [folds(), props.id()];
      hold(() => current.toggle(id), { triggerEdge: "bottom" });
    });
  return [
    <div
      class={() => cn("flex flex-col", !open() && "overflow-hidden")}
      style={() => ({
        "max-height": open() ? undefined : `${PREVIEW_HEIGHT}px`,
        "mask-image": folded() ? FOLDED_FADE : undefined,
      })}
    >
      <div ref={watch} class="flex shrink-0 flex-col">
        {props.children}
      </div>
    </div>,
    <Show when={tall}>
      <div class={() => cn("self-start", open() && "mt-2")}>
        <Button variant="ghost" size="sm" onPress={toggle}>
          {() => text(open() ? "turnSummary.showLess" : "turnSummary.showMore")}
        </Button>
      </div>
    </Show>,
  ];
}

/** A sender's mark and name as muted text, for a sender with no Pane to open. */
function SenderLabel(props: { label: Accessor<string>; mark: () => Child }): Child {
  return (
    <span class="flex h-7 max-w-full min-w-0 flex-row items-center gap-2 px-2 text-meta text-muted-foreground">
      <span class="flex shrink-0">{props.mark()}</span>
      <span class="truncate">{props.label}</span>
    </span>
  );
}

interface SenderProps {
  sender: UserMessageItemSender;
  serverId?: string;
  agentId?: string;
  model?: PaneModel | null;
}

/** An agent this Pane knows, read only when `serverId` is the Pane's own Host. */
function knownAgent(model: PaneModel | null | undefined, serverId?: string, agentId?: string) {
  return serverId && agentId && model?.serverId === serverId ? model.agent(agentId) : undefined;
}

/**
 * Who sent a message from another agent. Another Stoa agent on this Host is a ghost button with
 * its provider's mark that opens its Pane, where Stoa can open one. A sender only the provider's
 * record names (a Claude subagent handing back its report, the main agent writing to a subagent,
 * another Claude session) is this Pane's provider mark and the name the provider gives, the main
 * agent's in the App's language (patch 0047).
 */
function Sender(props: Accessor<SenderProps>): Child {
  // Drawn again as the provider or its Host becomes known.
  const mark =
    (provider: Accessor<string>, host: Accessor<string | undefined>) => (): Child => () => (
      <HostProviderMark provider={provider()} serverId={host()} size={16} color="currentColor" />
    );
  const peer = computed(() => {
    const { sender } = props();
    return "kind" in sender ? sender : null;
  });
  return (
    <div class="flex max-w-full flex-row">
      {() => {
        if (peer()) {
          const provider = () => {
            const { model, serverId, agentId } = props();
            return knownAgent(model, serverId, agentId)?.provider ?? "";
          };
          const label = () => {
            const sender = peer();
            const name =
              sender?.role === "coordinator" ? text("message.sender.coordinator") : sender?.name;
            return text("turnSummary.sentBy", { name });
          };
          return <SenderLabel label={label} mark={mark(provider, () => untrack(props).serverId)} />;
        }
        return untrack(() => <AgentSender props={props} mark={mark} />);
      }}
    </div>
  );
}

function AgentSender(input: {
  props: Accessor<SenderProps>;
  mark: (provider: Accessor<string>, host: Accessor<string | undefined>) => () => Child;
}): Child {
  const { props } = input;
  const sender = () => props().sender as Extract<UserMessageItemSender, { id: string }>;
  const host = () => sender().serverId ?? props().serverId;
  const agent = computed(() => knownAgent(props().model, host(), sender().id));
  const label = () =>
    text("turnSummary.sentBy", { name: agent()?.title ?? sender().title ?? sender().id });
  const mark = input.mark(() => agent()?.provider ?? "", host);
  // The sender is another agent on this Pane's Host, whose agent id is its Pane's.
  const services = () => {
    const { serverId } = props();
    return serverId ? findServices(serverId) : null;
  };
  const openable = computed(() => {
    agent();
    return services()?.canOpenAgent(sender().id) ?? false;
  });
  const open = () =>
    untrack(() => {
      const found = services();
      const id = sender().id;
      if (found) void found.openAgent(id).catch((error) => found.notify(error));
    });
  return () =>
    openable() ? (
      <Button variant="ghost" size="sm" leftIcon={mark} numberOfLines={1} onPress={open}>
        {label}
      </Button>
    ) : (
      <SenderLabel label={label} mark={mark} />
    );
}

export interface UserMessageProps {
  row: UserMessageItem;
  serverId?: string;
  agentId?: string;
  model?: PaneModel | null;
  client?: StoaDaemonClient | null;
  capabilities?: AgentCapabilityFlags;
  /** The conversation is shown to read, as a shared one is: nothing rewinds it. */
  readOnly?: boolean;
  /** The message is on its way to the Host. */
  pending?: boolean;
  /** The Pane's toasts, which say why a rewind failed. */
  toast?: Toaster | null;
}

/**
 * A message the user sent, or another agent sent in, on the right in a pressed-fill bubble: who
 * sent it, its images and attachments, and its words, folded when long. Under it, when it was sent,
 * rewinding the agent to it (only to the user's own messages, in the ways the agent offers) and
 * copying it. Those wait for a pointer on screens that can hover; touch and compact screens keep
 * them in view.
 */
export function UserMessage(props: Accessor<UserMessageProps>): Child {
  const restore = readContext(RewindRestore);
  const row = computed(() => props().row);
  const words = computed(() => row().text);
  const hasText = computed(() => words().trim().length > 0);
  const images = computed(() => row().images ?? []);
  const attachments = computed(() => row().attachments ?? []);
  const sender = computed(() => row().sender, {
    equals: (before, after) => JSON.stringify(before) === JSON.stringify(after),
  });
  const pointed = signal(false);
  const actionsShown = () => !props().pending && (isNarrowWindow() || !finePointer() || pointed());
  const rewindable = computed(() => {
    const { capabilities, row } = props();
    return Boolean(capabilities && row.messageId && !row.sender);
  });

  const rewinding = signal(false);
  const rewind = async (mode: RewindMode) => {
    if (untrack(rewinding)) return;
    const { client, serverId, agentId, model, toast, row } = untrack(props);
    const giveBack = restore?.capture();
    rewinding.set(true);
    try {
      await rewindAgent({ client, serverId, agentId, model }, row.messageId, mode);
      if (rewindsMessages(mode)) giveBack?.(row.text);
    } catch (error) {
      toast?.error(error);
      throw error;
    } finally {
      rewinding.set(false);
    }
  };

  return (
    <article
      data-testid="user-message"
      aria-busy={() => (props().pending ? "true" : "false")}
      class="flex select-text flex-row justify-end"
    >
      <div
        class="flex max-w-full cursor-auto flex-col items-end"
        onPointerEnter={() => pointed.set(true)}
        onPointerLeave={() => pointed.set(false)}
      >
        <Show when={sender}>
          {(from) => {
            // The sender as it last was, while the row lets go of it.
            let last = from();
            return Sender(() => {
              const { serverId, agentId, model } = props();
              last = sender() ?? last;
              return { sender: last, serverId, agentId, model };
            });
          }}
        </Show>
        <div class="flex min-w-0 shrink flex-col rounded-2xl rounded-tr-none bg-interactive-pressed p-4">
          <Preview id={() => row().id}>
            <Show when={() => images().length > 0}>
              <div
                class={() =>
                  cn(
                    "flex flex-row flex-wrap gap-2",
                    (hasText() || attachments().length > 0) && "mb-2",
                  )
                }
              >
                <For each={images} keyBy={(image) => image.id}>
                  {(image) => {
                    const sent = untrack(image);
                    return isOmittedImage(sent) ? (
                      <OmittedImagePill />
                    ) : (
                      <SentImagePill image={sent} />
                    );
                  }}
                </For>
              </div>
            </Show>
            <Show when={() => attachments().length > 0}>
              <div class={() => cn("flex flex-row flex-wrap gap-2", hasText() && "mb-2")}>
                <For
                  each={attachments}
                  keyBy={(attachment, index) => `${attachment.type}:${index}`}
                >
                  {(attachment) => <SentAttachmentPill attachment={untrack(attachment)} />}
                </For>
              </div>
            </Show>
            <Show when={hasText}>
              <span
                data-message-text="true"
                class="select-text text-ui text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {words}
              </span>
            </Show>
          </Preview>
        </div>
        <Show when={hasText}>
          <div
            data-testid="user-message-trailing-row"
            class="mt-2 flex h-6 flex-row items-center gap-2 self-end"
            style={() => ({
              opacity: actionsShown() ? "1" : "0",
              "pointer-events": actionsShown() ? "auto" : "none",
            })}
          >
            <Show when={() => row().timestamp}>
              {(timestamp) => (
                <span data-testid="user-message-timestamp" class="text-meta text-muted-foreground">
                  {() => formatMessageTimestamp(timestamp())}
                </span>
              )}
            </Show>
            <Show when={rewindable}>
              <RewindMenu
                flags={() => props().capabilities}
                readOnly={() => Boolean(props().readOnly)}
                busy={rewinding}
                onRewind={rewind}
              />
            </Show>
            <CopyButton
              read={() => untrack(words)}
              label={text("message.actions.copyMessage")}
              class="-mr-1"
            />
          </div>
        </Show>
      </div>
    </article>
  );
}
