/**
 * The Composer: the input area under the conversation. It gathers the queued prompts and a send
 * error, the `/` and `@` suggestions, the field and its toolbar (the attachment menu, the agent's
 * controls, the context window meter and the trailing disc), the attachment tray, files dropped on
 * the conversation and the image shown larger. It hands sends, steers, queued prompts, uploads,
 * Stoa's own `/` commands and recalled prompts to the Agent core, and while its Pane has focus it
 * takes the `message-input.focus` shortcut. A new agent's draft hands its
 * send to the draft's first send instead (`draft-composer`).
 */

import { publishAfterFrame } from "@stoa/agent-core/after-frame";
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import type { DraftControls } from "@stoa/agent-core/composer/agent-controls/types";
import { ComposerRecall } from "@stoa/agent-core/composer/recall";
import type { PaneDraft } from "@stoa/agent-core/composer-draft";
import { composerSuggestions } from "@stoa/agent-core/composer-suggestions";
import { isNarrowWindow, NARROW_COMPOSER_WIDTH } from "@stoa/agent-core/constants/layout";
import { controlFit, TOOLBAR_RING_SIZES } from "@stoa/agent-core/controls-layout";
import { focusWithRetries } from "@stoa/agent-core/focus-input";
import { text } from "@stoa/agent-core/i18n/text";
import type { LocalCommand } from "@stoa/agent-core/local-commands";
import type { DraftForCommands } from "@stoa/agent-core/native-command-catalog";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { appSettings } from "@stoa/agent-core/pane-settings";
import { type ComposerPrompt, cancelTurn } from "@stoa/agent-core/prompt-actions";
import { readProviderCatalog } from "@stoa/agent-core/provider-catalog";
import { findServices } from "@stoa/agent-core/services";
import type { ShortcutRouter } from "@stoa/agent-core/shortcut-router";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  readContext,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { coarsePointer } from "@/touch-input";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { Image, Paperclip } from "@/ui/icons";
import { mediaQuery } from "@/ui/media";
import { surfaceActive } from "@/ui/surface";
import {
  AgentControls,
  type ControlsHost,
  DraftAgentControls,
} from "../agent-controls/agent-controls";
import { ContextWindowMeter } from "../agent-controls/context-window-meter";
import { ImageViewer } from "../attachments/image-viewer";
import type { Toaster } from "../shell/toast";
import { ComposerAttachmentTray } from "./attachment-tray";
import { composerAttachments } from "./attachments";
import { SuggestionPopover } from "./autocomplete";
import type { PaneComposer } from "./editing-session";
import { composerField } from "./field";
import { FileDropContext, receiveDrops } from "./file-drop";
import { ComposerInputArea, inputAnchorClass } from "./input-area";
import { type AttachmentMenuItem, type KeyPress, MessageInput } from "./message-input";
import { personalDraft } from "./personal-draft";
import { PrepareAgent } from "./prepare-agent";
import { QueuedMessages } from "./queue";
import { composerSend } from "./send";

export interface ComposerProps {
  model: PaneModel;
  serverId: string;
  /** The agent, or for a new agent's draft its Tab. */
  agentId: string;
  workspaceId: string;
  cwd: Accessor<string>;
  draft: PaneDraft;
  session: PaneComposer;
  /** Whether the Pane has focus: the Composer then takes keys and the cursor. */
  paneFocused: Accessor<boolean>;
  /** Whether the Composer is narrow, which folds the agent's controls. */
  compact: Accessor<boolean>;
  /** The context scopes whose attachments the Composer shows and sends. */
  scopeKeys: Accessor<readonly string[]>;
  toast: Toaster;
  keys: ShortcutRouter;
  autoFocus: Accessor<boolean>;
  openWorkspaceAttachment?(attachment: ContextAttachment): void;
  runCommand?(command: LocalCommand): Promise<void>;
  /** Called as a prompt goes out; with the Composer's height as it changes. */
  sending?(): void;
  resized?(height: number): void;
  /** Clears the Pane's attention once the agent takes a prompt. */
  attention?(): void;
  /** A new agent's draft: its first send, whether it is being created, its controls and commands. */
  creation?: {
    submit(prompt: ComposerPrompt): Promise<void>;
    submitting: Accessor<boolean>;
    controls: Accessor<DraftControls>;
    commands: Accessor<DraftForCommands | undefined>;
    /** Gets how to put the cursor in the field. */
    focusInput(focus: () => void): void;
  };
}

let composers = 0;

export function Composer(props: ComposerProps): Child {
  const { model, agentId, draft, session, creation } = props;
  const prepare = readContext(PrepareAgent);
  const active = surfaceActive();
  const client = () => model.client();
  const connected = () => client() !== null;
  const report = (cause: unknown) => props.toast.error(cause);
  const recall = new ComposerRecall();
  const caret = signal(0);
  const caretAfterFrame = publishAfterFrame((index: number) => caret.set(index));
  onCleanup(() => caretAfterFrame.cancel());

  const field = composerField({
    draft,
    session,
    paneFocused: props.paneFocused,
    selected: ({ start }) => caretAfterFrame.stage(start),
  });
  const focusField = () => {
    focusWithRetries({ focus: field.focus, isFocused: field.isFocused });
  };
  creation?.focusInput(focusField);

  const agent = computed(() => model.agent(agentId));
  const conversation = model.conversation(agentId);
  const running = () => conversation.turn().running;
  const cancelling = () => conversation.turn().stopping;
  const stop = () => {
    const turn = untrack(conversation.turn);
    const cancel = cancelTurn({
      client: untrack(client),
      agentId,
      running: turn.running,
      cancelling: turn.stopping,
      connected: untrack(connected),
    });
    if (!cancel) return;
    const services = findServices(props.serverId);
    const request = services?.beginCancellation();
    void cancel.catch(report).finally(() => {
      if (request !== undefined && findServices(props.serverId) === services)
        services?.settleCancellation(request);
    });
    field.focus();
  };

  const provider = () => creation?.controls().provider ?? agent()?.provider ?? null;
  const catalog = readProviderCatalog({ model, cwd: props.cwd, active });
  const attachments = composerAttachments({
    draft,
    serverId: props.serverId,
    workspaceId: props.workspaceId,
    formats: () =>
      catalog.entries()?.find((entry) => entry.provider === provider())?.imageMimeTypes,
    scopeKeys: props.scopeKeys,
    inspect: props.openWorkspaceAttachment,
    focus: focusField,
    report,
  });
  const { settings } = appSettings();
  const sync = personalDraft({
    serverId: props.serverId,
    first: !!creation,
    draft,
    field,
    focused: props.paneFocused,
    hasContext: () => attachments.selected().length > draft.attachments().length,
  });
  const send = composerSend({
    sync,
    currentText: field.text,
    model,
    agentId,
    cwd: props.cwd,
    client,
    running,
    steers: () => settings().sendBehavior === "steer",
    attachments,
    submit: creation?.submit,
    runCommand: props.runCommand,
    sending: props.sending,
    sent: props.attention,
    settleDraft: () => draft.clear("sent"),
    setText: (value) => field.replaceText(value),
    setAttachments: (items) => draft.setAttachments(items),
    blur: creation ? field.blur : undefined,
    imagesFailed: () => report(text("composer.attachments.conversionFailed")),
  });
  const submitting = () => creation?.submitting() ?? false;
  const busy = computed(() => send.busy() || submitting() || attachments.uploading());
  receiveDrops(readContext(FileDropContext), attachments.dropSink, busy);

  const inline = () => !session.fullscreen();
  const typed = () => draft.text();
  const suggestions = composerSuggestions({
    model,
    serverId: props.serverId,
    agentId,
    text: typed,
    caret: () => Math.min(caret(), typed().length),
    draft: creation?.commands,
    active,
    setText: (value) => field.replaceText(value),
    applied: () => field.focus(),
    run: send.runCommand,
    canRun: () => attachments.selected().length === 0,
  });
  const suggesting = computed(() => inline() && props.paneFocused() && !recall.isShowing(typed()));
  const keyPress = (event: KeyPress): boolean => {
    if (untrack(suggesting) && suggestions.keyPress(event)) return true;
    const recalled = recall.handleKeyPress(event, () => conversation.sentMessages.peek());
    if (recalled === null) return false;
    event.preventDefault();
    field.replaceText(recalled);
    return true;
  };

  // The focus shortcut goes to the Composer whose field already has the cursor first.
  const routeId = `composer:${++composers}`;
  effect(() => {
    const priority = field.focused() ? 200 : 100;
    onCleanup(
      props.keys.add({
        id: routeId,
        actions: ["message-input.focus"],
        priority,
        active: () => untrack(props.paneFocused),
        take() {
          focusField();
          return true;
        },
      }),
    );
  });

  const compactScreen = computed(() => isNarrowWindow());
  const finePointer = mediaQuery("(hover: hover) and (pointer: fine)");
  const sizing = () => controlFit(compactScreen());
  const host: ControlsHost = {
    toast: props.toast,
    closed: () => {
      if (coarsePointer()) return;
      if (creation) untrack(creation.controls).onDropdownClose?.();
      else focusField();
    },
  };
  const controls = creation ? (
    <DraftAgentControls
      draft={() => ({ ...creation.controls(), compactLayout: props.compact() })}
      host={host}
    />
  ) : (
    <AgentControls model={model} agentId={agentId} compactComposer={props.compact} host={host} />
  );
  const meter = (
    <ContextWindowMeter
      usage={() => {
        const usage = agent()?.lastUsage;
        return {
          limit: usage?.contextWindowMaxTokens ?? null,
          used: usage?.contextWindowUsedTokens ?? null,
          cost: usage?.totalCostUsd ?? null,
          ring: TOOLBAR_RING_SIZES[sizing()],
        };
      }}
    />
  );
  const menu: AttachmentMenuItem[] = [
    {
      id: "image",
      label: text("composer.attachments.addImage"),
      icon: <Image size={ICON_SIZE.md} color="var(--muted-foreground)" />,
      select: () => void attachments.chooseImages(),
    },
    {
      id: "file",
      label: text("composer.attachments.addFile"),
      icon: <Paperclip size={ICON_SIZE.md} color="var(--muted-foreground)" />,
      select: () => void attachments.chooseFiles(),
    },
  ];

  const failure = () => {
    const message = send.error();
    return message ? <Alert>{message}</Alert> : null;
  };

  return (
    <div
      class="contents"
      onPointerDownCapture={(event: PointerEvent) => {
        if (event.target instanceof HTMLTextAreaElement) prepare?.();
      }}
      onBeforeInputCapture={(event: InputEvent) => {
        if (event.target instanceof HTMLTextAreaElement) prepare?.();
      }}
    >
      <ComposerInputArea
        fullscreen={session.fullscreen}
        before={
          <ImageViewer
            source={computed(() => {
              const preview = attachments.preview();
              return preview ? { type: "attachment" as const, ...preview } : null;
            })}
            onMarkup={attachments.applyMarkup}
            onClose={attachments.closePreview}
          />
        }
      >
        <Show when={inline}>
          <QueuedMessages
            messages={conversation.queued}
            edit={send.editQueued}
            sendNow={(id) => void send.sendQueued(id)}
          />
          {failure}
        </Show>
        {sync?.status()}
        <Show when={() => !!send.uploadStatus()}>
          <div class="flex min-w-0 items-center gap-2 px-3 text-caption text-muted-foreground">
            <span class="min-w-0 flex-1 truncate" role="status">
              {send.uploadStatus}
            </span>
            <Button variant="ghost" size="xs" onClick={send.cancelUpload}>
              {text("common.actions.cancel")}
            </Button>
          </div>
        </Show>
        <SuggestionPopover
          visible={() => suggesting() && suggestions.visible()}
          class={() => inputAnchorClass(session.fullscreen())}
          options={suggestions.options}
          selectedIndex={suggestions.selectedIndex}
          status={suggestions.status}
          choose={(option) => suggestions.choose(option, field.snapshot())}
        >
          <MessageInput
            field={field}
            session={session}
            active={props.paneFocused}
            placeholder={() =>
              text(
                props.compact() ? "composer.placeholders.mobile" : "composer.placeholders.desktop",
              )
            }
            autoFocus={() => props.autoFocus() && !compactScreen() && finePointer()}
            disabled={() => submitting() || send.preparing()}
            connected={connected}
            cwd={props.cwd}
            attachments={attachments.selected}
            tray={
              <ComposerAttachmentTray
                attachments={attachments.selected}
                disabled={send.preparing}
                pendingFiles={attachments.pending}
                imageConversions={attachments.conversions}
                onOpen={attachments.open}
                onRemove={attachments.remove}
              />
            }
            menu={menu}
            addImages={attachments.addImages}
            error={send.error}
            controls={controls}
            meter={meter}
            stop={stop}
            cancelling={cancelling}
            running={running}
            sendBehavior={() => settings().sendBehavior}
            permissionPending={() =>
              Array.from(conversation.permissions().values()).some(
                ({ request }) => request.name !== "request_user_input_async",
              )
            }
            sendShortcut={() => settings().sendShortcut}
            busy={busy}
            submit={send.submit}
            queue={send.enqueue}
            keyPress={keyPress}
            heightChanged={props.resized}
          />
        </SuggestionPopover>
      </ComposerInputArea>
    </div>
  );
}

/** Whether `element` is narrower than a phone's content, followed as it resizes. */
export function narrowComposer(): {
  compact: Accessor<boolean>;
  measure(element: HTMLElement): void;
} {
  const compact = signal(untrack(() => isNarrowWindow()));
  return {
    compact,
    measure(element) {
      const check = () => {
        const width = element.getBoundingClientRect().width;
        // A retained Pane has no width while it is hidden.
        if (width > 0) compact.set(width < NARROW_COMPOSER_WIDTH);
      };
      queueMicrotask(check);
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(check);
      observer.observe(element);
      onCleanup(() => observer.disconnect());
    },
  };
}

export interface LiveComposerProps
  extends Omit<ComposerProps, "compact" | "scopeKeys" | "autoFocus" | "creation"> {
  scopeKey: Accessor<string>;
}

/** A running agent's Composer, at the bottom of its conversation. */
export function LiveComposer(props: LiveComposerProps): Child {
  const layout = narrowComposer();
  const scopes = computed(() => [props.scopeKey()], {
    equals: (a, b) => a[0] === b[0],
  });
  return (
    <div
      ref={(element) => layout.measure(element)}
      class="relative flex min-h-0 min-w-0 w-full grow flex-col"
    >
      <Composer {...props} compact={layout.compact} scopeKeys={scopes} autoFocus={() => true} />
    </div>
  );
}
