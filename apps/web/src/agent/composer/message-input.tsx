/**
 * The Composer's input: the field, the toolbar under it (the attachment menu, the agent's controls,
 * the context window meter and the trailing disc that sends, steers, queues or stops) and the full
 * screen editor.
 *
 * Enter sends as the send shortcut setting says and Shift+Enter adds a line; while the agent runs,
 * the send and the other send (Mod+Enter, a long press on the disc) split between handing the
 * prompt to the agent and queueing it. An Enter that belongs to an input method's composition is
 * the input method's, and an on-screen keyboard's Enter adds a line on a touch screen while a
 * hardware keyboard's sends: the on-screen one reports no physical key. With an on-screen keyboard
 * open the toolbar folds under the field, the attachment button and the primary action riding the
 * field's last line. Full screen keeps the same field, its text, caret and focus included; only the
 * chrome around it changes.
 */
import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import { composerRails } from "@stoa/agent-core/composer/input/toolbar-rails";
import {
  effectiveSendBehavior,
  enterSend,
  foldsToolbar,
  glyphRailOffset,
  type SendCommand,
  sendCommands,
  typedOnScreen,
} from "@stoa/agent-core/composer-policy";
import { composerSendCopy } from "@stoa/agent-core/composer-send-copy";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import {
  type ControlFit,
  controlFit,
  TOOLBAR_DISCS,
  TOOLBAR_HEIGHTS,
  TOOLBAR_ICONS,
  TOOLBAR_SPACING,
  toolbarGlyphs,
} from "@stoa/agent-core/controls-layout";
import { focusWithRetries } from "@stoa/agent-core/focus-input";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { onScreenKeyboardOpen } from "@stoa/agent-core/on-screen-keyboard";
import { openPaneOverlay, overlayOpen } from "@stoa/agent-core/overlays";
import { discardAttachments } from "@stoa/agent-core/pane-attachments";
import type { SendKey, SendWhileBusy } from "@stoa/agent-core/pane-settings";
import { paneShortcutKeys } from "@stoa/agent-core/pane-shortcuts";
import type { ComposerPrompt } from "@stoa/agent-core/prompt-actions";
import { onMac, writeKeys } from "@stoa/agent-core/shortcut-labels";
import { clipboardImages, keepImages } from "@stoa/agent-core/utils/image-attachments-from-files";
import { pointerCanHover } from "@stoa/agent-core/web-pointer";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { coarsePointer } from "@/touch-input";
import { Alert } from "@/ui/alert";
import { Button as StoaButton } from "@/ui/button";
import { ArrowUp, ListPlus, Maximize2, Minimize2, Plus, Square } from "@/ui/icons";
import { Textarea } from "@/ui/textarea";
import { pressHandlers } from "../controls/button";
import { LoadingSpinner } from "../display/loading-spinner";
import { Shortcut } from "../display/shortcut";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../overlays/menu";
import { Tooltip } from "../overlays/tooltip";
import { DiscButton } from "./disc-button";
import type { PaneComposer } from "./editing-session";
import type { ComposerField } from "./field";
import { fieldHeight } from "./field-height";

/** A column that keeps its size, as each of the Composer's boxes is. */
const BOX = "relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col";
/** Folded controls take no presses, nor does anything in them. */
const FOLDED = "pointer-events-none [&_*]:pointer-events-none";
/** The field's least height, unless folded: then one line of its text. */
const LEAST_HEIGHT = 46;
/** The greatest height on a phone, and the least greatest height elsewhere. */
const GREATEST_HEIGHT = 160;
/** Elsewhere the field grows up to this part of the window's height. */
const WINDOW_SHARE = 0.5;
/** The field's line before it has drawn one: 15px text at 1.4. */
const LINE_BEFORE_DRAWN = 21;
const FOLD_MS = 300;
const FOLD_MOTION = "var(--motion-layout) var(--motion-ease-emphasized)";
/** A keyboard that never says it closed does not hold the attachment menu back longer. */
const KEYBOARD_CLOSE_WAIT_MS = 1000;
/** The gap between the field and the toolbar under it. */
const TOOLBAR_GAP = 12;
/** Folded, the text keeps this far from the raised attachment glyph and the raised disc. */
const TEXT_FROM_ATTACH = 14;
const TEXT_FROM_DISC = 8;

const px = (value: number) => `${value}px`;

/**
 * The Composer's frame is the field, so Stoa's Textarea keeps only the text's look, without its
 * own fill, border, padding and focus ring.
 */
const FIELD_CLASS = cn(
  "min-h-0 rounded-none border-0 bg-transparent p-0 shadow-none transition-none hover:bg-transparent focus-visible:border-0 focus-visible:bg-transparent focus-visible:shadow-none",
  "w-full shrink resize-none text-foreground outline-none",
);

export interface AttachmentMenuItem {
  id: string;
  label: string;
  select(): void;
  icon: Child;
}

export interface MessageInputProps {
  field: ComposerField;
  session: PaneComposer;
  /** Whether this Composer takes keys: its Pane has focus. */
  active: Accessor<boolean>;
  placeholder: Accessor<string>;
  /** Puts the cursor in the field as the Pane takes focus. */
  autoFocus: Accessor<boolean>;
  /** A draft that is being created takes no edits. */
  disabled: Accessor<boolean>;
  connected: Accessor<boolean>;
  cwd: Accessor<string>;
  attachments: Accessor<readonly TrayAttachment[]>;
  /** The attachment tray, drawn in the field's frame above the text. */
  tray: Child;
  menu: readonly AttachmentMenuItem[];
  addImages(images: KeptAttachment[]): void;
  /** Why the last send failed, drawn by Send while full screen. */
  error: Accessor<string | null>;
  /** The agent's controls, at the toolbar's start. */
  controls: Child;
  /** Before the trailing disc: the context window meter. */
  meter: Child;
  stop(): void;
  cancelling: Accessor<boolean>;
  running: Accessor<boolean>;
  sendBehavior: Accessor<SendWhileBusy>;
  permissionPending: Accessor<boolean>;
  sendShortcut: Accessor<SendKey>;
  /** Sending, uploading or creating the draft: no other send now. */
  busy: Accessor<boolean>;
  submit(prompt: ComposerPrompt): void;
  queue(prompt: ComposerPrompt): void;
  /** Sees each key first; true when it used the key. */
  keyPress(event: KeyPress): boolean;
  /** The inline Composer's height, as the conversation sizes itself against it. */
  heightChanged?(height: number): void;
}

export interface KeyPress {
  key: string;
  /** Shift, Alt, Ctrl or Meta was held. */
  hasModifier: boolean;
  preventDefault(): void;
  input: ReturnType<ComposerField["snapshot"]>;
}

/** The greatest field height for a window this tall. */
function greatestHeight(windowHeight: number, compact: boolean): number {
  if (compact || !(windowHeight > 0)) return GREATEST_HEIGHT;
  return Math.max(GREATEST_HEIGHT, Math.floor(windowHeight * WINDOW_SHARE));
}

/** The window's height, read from the visual viewport at its pinch scale where there is one. */
function windowHeight(): Accessor<number> {
  const read = () => {
    const viewport = window.visualViewport;
    return viewport
      ? Math.round(viewport.height * viewport.scale)
      : document.documentElement.clientHeight;
  };
  const height = signal(read());
  const target = window.visualViewport ?? window;
  const update = () => height.set(read());
  target.addEventListener("resize", update);
  onCleanup(() => target.removeEventListener("resize", update));
  return height;
}

/** Where the folded toolbar's raised controls sit on a field line `line` tall. */
function raisedGeometry(sizing: ControlFit, line: number) {
  const { attachReach, sendReach, inset } = composerRails(sizing);
  const disc = TOOLBAR_DISCS[sizing];
  return {
    discReach: Math.max(0, (disc - line) / 2),
    discEdgeInset: inset - sendReach,
    discInset: disc - sendReach,
    attachCentre: disc / 2 - attachReach,
  };
}

/** A transition of `properties` on the layout motion. */
function folding(properties: readonly string[]): string {
  return properties.map((property) => `${property} ${FOLD_MOTION}`).join(", ");
}

/** A toolbar glyph's ink: the foreground on touch, muted until a pointer rests on it. */
function glyphInk(sizing: ControlFit): string {
  return sizing === "touch" ? "text-foreground" : "text-muted-foreground hover:text-foreground";
}

/** The `+` that opens the attachment menu (a sheet on a phone). */
function AttachmentMenu(props: {
  sizing: Accessor<ControlFit>;
  disabled: Accessor<boolean>;
  items: readonly AttachmentMenuItem[];
  open: Accessor<boolean>;
  openChange(open: boolean): void;
  style: Accessor<Record<string, string | undefined>>;
}): Child {
  const label = text("composer.input.addAttachment");
  return (
    // Touch-sized, the plus is all thin arms, so the same gap beside the picker's glyph reads
    // wider; its highlight may overlap the picker's, as only one is ever pressed.
    <div
      class={BOX}
      style={() => ({
        ...props.style(),
        "margin-right": props.sizing() === "touch" ? "-2px" : "0px",
      })}
    >
      <Menu compactMode="sheet" open={props.open} onOpenChange={props.openChange}>
        <Tooltip
          content={label}
          side="top"
          align="center"
          offset={8}
          delay={0}
          enabledOnDesktop
          enabledOnMobile={false}
          disabled={props.disabled}
        >
          {(tip) => (
            <MenuTrigger>
              {(trigger) => (
                <DiscButton
                  ref={(element) => {
                    tip.ref(element);
                    trigger.ref(element);
                  }}
                  attributes={{ "aria-expanded": trigger["aria-expanded"] }}
                  label={() => label}
                  size={() => TOOLBAR_DISCS[props.sizing()]}
                  variant="ghost"
                  disabled={props.disabled}
                  press={() => trigger.onClick}
                  testID="message-input-attach-button"
                  class={() => glyphInk(props.sizing())}
                >
                  {() => <Plus size={toolbarGlyphs(props.sizing()).icon.size} />}
                </DiscButton>
              )}
            </MenuTrigger>
          )}
        </Tooltip>
        <MenuContent
          side="top"
          align="start"
          offset={8}
          minWidth={220}
          testID="message-input-attachment-menu"
          sheetTitle={label}
        >
          <For each={props.items}>
            {(item) => (
              <MenuItem
                testID={`message-input-attachment-menu-item-${item().id}`}
                onSelect={() => item().select()}
                leading={item().icon}
              >
                {item().label}
              </MenuItem>
            )}
          </For>
        </MenuContent>
      </Menu>
    </div>
  );
}

/** A ghost glyph button on the field's text rail that leaves the cursor in the field. */
function RailButton(props: { label: string; glyph: Child; press(): void }): Child {
  return (
    <StoaButton
      {...pressHandlers({ onPress: props.press })}
      variant="ghost"
      size="icon-sm"
      // The rail is offset for a touch-sized glyph button.
      touch="grow"
      aria-label={props.label}
      class="text-muted-foreground"
      onPointerDown={(event: PointerEvent) => event.preventDefault()}
    >
      {props.glyph}
    </StoaButton>
  );
}

export function MessageInput(props: MessageInputProps): Child {
  const { field, session } = props;
  const fullscreen = session.fullscreen;
  const compact = computed(() => isNarrowWindow());
  const sizing = computed(() => controlFit(compact()));
  const folded = computed(() =>
    foldsToolbar({ keyboardOpen: onScreenKeyboardOpen(), fullscreen: fullscreen() }),
  );
  // The field's height eases with the toolbar only while it folds or unfolds; typing keeps its
  // own pace.
  const foldedAs = signal(untrack(folded));
  const inMotion = computed(() => foldedAs() !== folded());
  effect(() => {
    if (!inMotion()) return;
    const now = folded();
    const timer = setTimeout(() => foldedAs.set(now), FOLD_MS);
    onCleanup(() => clearTimeout(timer));
  });
  const motion = !(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

  const drawnLine = signal<number | null>(null);
  const line = () => drawnLine() ?? LINE_BEFORE_DRAWN;
  const controlHeight = () => TOOLBAR_HEIGHTS[sizing()];
  const geometry = () => raisedGeometry(sizing(), line());
  const viewportHeight = windowHeight();
  const height = fieldHeight({
    field: field.element,
    min: () => (folded() ? line() : LEAST_HEIGHT),
    max: () => greatestHeight(viewportHeight(), compact()),
    fullscreen,
    text: field.text,
  });
  field.onText((value) => (value ? height.measure(value) : height.reset()));

  // Folding changes the field's line height.
  effect(() => {
    folded();
    const textarea = field.element();
    if (!textarea) return;
    queueMicrotask(() => {
      const measured = Number.parseFloat(getComputedStyle(textarea).lineHeight);
      if (Number.isFinite(measured)) drawnLine.set(measured);
    });
  });
  // Raised onto the field's last line, the primary action shares the right band with the full
  // screen button at the field's top, which shows only while the field holds both. A parent can
  // squeeze the field below its measured height, so its laid-out height decides.
  const foldedFieldHeight = signal(0);
  effect(() => {
    const textarea = field.element();
    if (!folded() || !textarea || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => foldedFieldHeight.set(textarea.offsetHeight));
    observer.observe(textarea);
    onCleanup(() => observer.disconnect());
  });
  const raisedCoverFullscreen = () =>
    folded() && foldedFieldHeight() < controlHeight() * 1.5 + line() / 2;
  const fullscreenButton = () => !raisedCoverFullscreen() && compact() && height.lines() > 2;

  const exitFullscreen = () => session.setFullscreen(false);
  // Escape leaves the full screen editor of the Pane the user is in; a retained Pane keeps its
  // editor open while hidden.
  effect(() => {
    if (!fullscreen() || !props.active()) return;
    onCleanup(
      openPaneOverlay({
        layer: 20,
        takeKey(event) {
          if (event.key !== "Escape") return false;
          event.preventDefault();
          exitFullscreen();
          return true;
        },
      }),
    );
  });

  const content = computed(() => field.hasText() || props.attachments().length > 0);
  const commands = computed(() =>
    sendCommands({
      behavior: effectiveSendBehavior(props.sendBehavior(), props.permissionPending()),
      running: props.running(),
      canQueue: true,
    }),
  );
  const busyPressable = () => props.busy() && props.running();

  const prompt = (forceSend?: boolean): ComposerPrompt | null => {
    const typed = field.text().trim();
    const attachments = [...untrack(props.attachments)];
    if (!typed && !attachments.length) return null;
    return { text: typed, attachments, cwd: untrack(props.cwd), forceSend };
  };
  const send = () => {
    const outgoing = prompt(untrack(props.running) || undefined);
    if (!outgoing) return;
    exitFullscreen();
    props.submit(outgoing);
  };
  const queue = () => {
    const outgoing = prompt();
    if (!outgoing) return;
    exitFullscreen();
    props.queue({ ...outgoing, forceSend: undefined });
  };
  const run = (command: SendCommand) => (command === "queue" ? queue() : send());
  const primary = () => {
    run(untrack(commands).primary);
    if (pointerCanHover()) field.focus();
  };
  const alternate = () => {
    const other = untrack(commands).alternate;
    if (other !== null) run(other);
  };

  // A pasted image becomes an image attachment.
  effect(() => {
    const textarea = field.element();
    if (!textarea || props.disabled() || !props.connected()) return;
    const pasting = new AbortController();
    const attach = async (images: ReturnType<typeof clipboardImages>) => {
      const kept = await keepImages(images);
      if (pasting.signal.aborted) await discardAttachments(kept);
      else if (kept.length) props.addImages(kept);
    };
    textarea.addEventListener(
      "paste",
      (event) => {
        const images = clipboardImages(event.clipboardData);
        if (!images.length) return;
        event.preventDefault();
        void attach(images).catch((error) =>
          console.error("[Composer] Pasted images could not be attached", error),
        );
      },
      { signal: pasting.signal },
    );
    onCleanup(() => pasting.abort());
  });

  const keyDown = (event: KeyboardEvent) => {
    if (field.composing() || isComposingKey(event)) return;
    const used = props.keyPress({
      key: event.key,
      hasModifier: event.shiftKey || event.metaKey || event.ctrlKey || event.altKey,
      preventDefault: () => event.preventDefault(),
      input: field.snapshot(),
    });
    if (used || event.key !== "Enter") return;
    if (props.busy() || props.disabled() || typedOnScreen(event, pointerCanHover())) return;
    const which = enterSend({
      sendsOnEnter: !isNarrowWindow(),
      shortcut: props.sendShortcut(),
      hasAlternate: commands().alternate !== null,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
    });
    if (!which) return;
    event.preventDefault();
    if (which === "alternate") alternate();
    else primary();
  };

  // As the Pane takes focus, the cursor goes to the field, unless a menu the same press opened (a
  // turn's fork, a message's rewind) holds it.
  const wantsCursor = computed(() => props.autoFocus() && props.active());
  effect(() => {
    if (!wantsCursor()) return;
    onCleanup(
      focusWithRetries({
        focus: () => {
          if (!overlayOpen()) field.focus();
        },
        isFocused: () => overlayOpen() || field.isFocused(),
        deferInitialAttempt: true,
      }),
    );
  });

  // A menu lets the keyboard go as it opens, and the window then grows under it. Pressed while
  // folded, the attachment menu first lets the keyboard close, so it opens against the button where
  // the unfolded Composer puts it; going back to the field drops it.
  const attachMenu = signal<"closed" | "waiting" | "open">("closed");
  const attachMenuChange = (open: boolean) => {
    if (open && untrack(folded)) {
      // The field lets go first: going back to it is what drops the waiting menu.
      field.blur();
      attachMenu.set("waiting");
      return;
    }
    attachMenu.set(open ? "open" : "closed");
  };
  effect(() => {
    if (attachMenu() !== "waiting") return;
    if (field.focused()) attachMenu.set("closed");
    else if (!folded()) attachMenu.set("open");
    else {
      const timer = setTimeout(() => attachMenu.set("open"), KEYBOARD_CLOSE_WAIT_MS);
      onCleanup(() => clearTimeout(timer));
    }
  });

  const showsStop = computed(() => !fullscreen() && !content() && props.running());
  const copyFor = (command: SendCommand, canStop: boolean) =>
    composerSendCopy(
      command,
      props.sendBehavior(),
      props.running(),
      canStop,
      props.permissionPending(),
    );
  const copy = computed(() => copyFor(commands().primary, showsStop() || busyPressable()));
  const alternateCopy = computed(() => {
    const other = commands().alternate;
    return other !== null && copy().purpose !== "stop" ? copyFor(other, false).tooltip : null;
  });
  const alternateChord = () => {
    if (props.sendShortcut() === "mod-enter" || compact()) return text("composer.input.longPress");
    return onMac() ? "⌘Enter" : "Ctrl+Enter";
  };
  const discBlocked = computed(() =>
    showsStop()
      ? !props.connected() || props.cancelling()
      : props.disabled() ||
        (!busyPressable() && props.busy()) ||
        (!content() && (fullscreen() || !props.busy())),
  );
  const discGlyph = () => {
    if (showsStop() ? props.cancelling() : props.busy())
      return <LoadingSpinner size="small" color="currentColor" />;
    if (copy().purpose === "stop")
      return <Square size={TOOLBAR_ICONS[sizing()]} fill="currentColor" />;
    const Glyph = copy().purpose === "queue" ? ListPlus : ArrowUp;
    return <Glyph size={toolbarGlyphs(sizing()).icon.size} />;
  };
  const disc = () => (
    <Tooltip
      content={
        <div>
          <div class="flex items-center gap-2">
            {() => copy().tooltip}
            {() =>
              copy().purpose === "stop" ? null : (
                <Shortcut
                  keys={props.sendShortcut() === "mod-enter" ? ["mod", "Enter"] : ["Enter"]}
                />
              )
            }
          </div>
          <Show when={alternateCopy}>
            {(purpose) => <div>{() => `${alternateChord()}: ${purpose()}`}</div>}
          </Show>
          <Show when={() => copy().notice}>{(notice) => <div>{notice}</div>}</Show>
        </div>
      }
      side="top"
      align="center"
      offset={8}
      delay={0}
      enabledOnDesktop
      enabledOnMobile={false}
      disabled={discBlocked}
    >
      {(tip) => (
        <DiscButton
          ref={tip.ref}
          label={() => copy().accessibleName}
          size={() => TOOLBAR_DISCS[sizing()]}
          variant={() => (showsStop() ? "destructive" : "default")}
          // With nothing to send, the disc goes neutral instead of a washed-out primary.
          class={() => (discBlocked() && !showsStop() ? "bg-muted-foreground" : "")}
          disabled={discBlocked}
          press={() => (copy().purpose === "stop" ? props.stop : primary)}
          longPress={() => (alternateCopy() ? alternate : undefined)}
          keepInputFocus={() => !showsStop() && coarsePointer() && field.isFocused()}
        >
          {discGlyph}
        </DiscButton>
      )}
    </Tooltip>
  );

  const focusKeys = computed(() => paneShortcutKeys("focus-message-input", onMac()));
  const focusHint = () => {
    const keys = focusKeys();
    if (!keys) return "";
    return text("composer.input.focusHint", {
      action: text("composer.input.focusInput"),
      shortcut: keys[0] ? writeKeys(keys[0], onMac()) : "",
    });
  };

  const fieldStyle = () => {
    if (fullscreen()) return { flex: "1", height: "100%" };
    const style: Record<string, string> = {
      height: px(height.height()),
      "min-height": px(folded() ? line() : LEAST_HEIGHT),
      "max-height": px(greatestHeight(viewportHeight(), compact())),
    };
    if (folded()) {
      const at = geometry();
      style["padding-right"] = px(at.discInset + TEXT_FROM_DISC);
      style["padding-left"] = px(
        at.attachCentre + toolbarGlyphs(sizing()).icon.size / 2 + TEXT_FROM_ATTACH,
      );
    }
    if (motion && inMotion())
      style.transition = folding(["height", "min-height", "padding-left", "padding-right"]);
    return style;
  };

  const surface = (
    <div class={() => cn(BOX, "composer-field-row shrink", fullscreen() && "flex-1")}>
      <Textarea
        ref={(textarea) => field.bind(textarea as HTMLTextAreaElement, keyDown)}
        data-composer-input=""
        placeholder={props.placeholder}
        aria-label={text("composer.input.accessibilityLabel")}
        readOnly={props.disabled}
        dir="auto"
        autocomplete="on"
        autocorrect="off"
        class={() => cn(FIELD_CLASS, compact() && !fullscreen() && "pr-8")}
        style={fieldStyle}
      />
      <Show
        when={() =>
          props.active() &&
          !fullscreen() &&
          !folded() &&
          pointerCanHover() &&
          focusHint().trim() !== ""
        }
      >
        <span class="composer-focus-hint pointer-events-none whitespace-nowrap text-meta text-muted-foreground opacity-50">
          {focusHint}
        </span>
      </Show>
    </div>
  );

  const railGlyph = () => TOOLBAR_ICONS[sizing()];
  const railOffset = () => glyphRailOffset(TOOLBAR_HEIGHTS[sizing()], railGlyph());
  const foldTransition = motion ? folding(["margin-bottom", "opacity", "transform"]) : undefined;
  const raised = () => ({
    transition: foldTransition,
    transform: folded()
      ? `translateY(${-(controlHeight() + TOOLBAR_GAP) + Math.max(0, (controlHeight() - line()) / 2)}px)`
      : undefined,
  });
  const fade = () => ({ transition: foldTransition, opacity: folded() ? "0" : "1" });
  const gap = () => px(TOOLBAR_SPACING[sizing()]);

  const toolbar = () => (
    // The row keeps a whole touch target's height; its disc-sized controls centre in it.
    <div
      class="flex shrink-0 flex-row items-center justify-between"
      style={() => {
        const rails = composerRails(sizing());
        return {
          "min-height": px(controlHeight()),
          "margin-left": px(-rails.attachReach),
          "margin-right": px(-rails.sendReach),
          transition: foldTransition,
          "margin-bottom": folded() ? px(-(controlHeight() + TOOLBAR_GAP)) : undefined,
        };
      }}
    >
      <div class="flex min-w-0 shrink grow flex-row items-center" style={() => ({ gap: gap() })}>
        <AttachmentMenu
          sizing={sizing}
          disabled={() => !props.connected() || props.disabled()}
          items={props.menu}
          open={() => attachMenu() === "open"}
          openChange={attachMenuChange}
          style={raised}
        />
        <div
          class={() => cn("flex min-w-0 shrink grow flex-row items-center", folded() && FOLDED)}
          style={() => ({ ...fade(), gap: gap() })}
          aria-hidden={() => (folded() ? "true" : undefined)}
        >
          {props.controls}
        </div>
      </div>
      <div class="flex shrink-0 flex-row items-center" style={() => ({ gap: gap() })}>
        <div
          class={() => cn("flex flex-row items-center", folded() && FOLDED)}
          style={() => ({ ...fade(), gap: gap() })}
          aria-hidden={() => (folded() ? "true" : undefined)}
        >
          {props.meter}
        </div>
        {/* Touch-sized, the row's highlights touch, but the disc is always painted, so a pressed
            neighbour keeps clear of it rather than merging with it. */}
        <div class={() => cn(BOX, sizing() === "touch" && "ml-2")} style={raised}>
          {disc}
        </div>
      </div>
    </div>
  );

  const frameStyle = () => {
    const rails = composerRails(sizing());
    const style: Record<string, string | undefined> = {
      "border-radius": px(rails.radius),
      "padding-top": px(rails.top),
      "padding-bottom": px(rails.bottom),
      "padding-left": px(rails.inset),
      "padding-right": px(rails.inset),
      transition: motion ? folding(["padding-top", "padding-bottom"]) : undefined,
    };
    if (folded()) {
      // The disc keeps as far from the top and bottom edges as its corner leaves it from the side.
      const at = geometry();
      style["padding-top"] = px(at.discReach + at.discEdgeInset);
      style["padding-bottom"] = px(at.discReach + at.discEdgeInset);
    }
    return style;
  };

  let root!: HTMLElement;
  // The conversation sizes itself against the inline Composer; full screen covers it.
  queueMicrotask(() => {
    if (!root?.isConnected || typeof ResizeObserver === "undefined") return;
    let reported: number | null = null;
    const report = () => {
      const measured = root.getBoundingClientRect().height;
      if (measured === reported) return;
      reported = measured;
      if (!untrack(fullscreen)) props.heightChanged?.(measured);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    stopReporting = () => observer.disconnect();
  });
  let stopReporting: (() => void) | undefined;
  onCleanup(() => stopReporting?.());

  return (
    <div
      ref={(element) => {
        root = element;
      }}
      class={() => cn(BOX, "shrink", fullscreen() && "flex-1")}
      data-testid="message-input-root"
    >
      <div
        class={() => cn(BOX, "shrink", fullscreen() && "flex-1 gap-3 bg-field p-4")}
        data-testid={() => (fullscreen() ? "composer-fullscreen" : undefined)}
      >
        <Show when={fullscreen}>
          <div class={cn(BOX, "items-end")}>
            <div class={BOX} style={() => ({ "margin-right": px(railOffset()) })}>
              <RailButton
                label={text("composer.input.exitFullscreen")}
                glyph={() => <Minimize2 size={railGlyph()} />}
                press={exitFullscreen}
              />
            </div>
          </div>
        </Show>
        <div
          class={() =>
            cn("relative z-0 flex min-h-0 min-w-0 flex-col", fullscreen() ? "flex-1" : "shrink")
          }
        >
          <div
            class={() =>
              fullscreen()
                ? cn(BOX, "flex-1 shrink")
                : cn(
                    BOX,
                    // Like Stoa's fields, the fill runs to the outer edge of a transparent border.
                    "shrink gap-3 border border-transparent bg-field",
                    // Lifts the Composer off the chat it sits under on phones.
                    compact() && "shadow-layer-pane",
                    // Clips the folded toolbar, and keeps clipping while it unfolds.
                    (folded() || inMotion()) && "overflow-hidden",
                  )
            }
            style={() => (fullscreen() ? undefined : frameStyle())}
          >
            {() => (fullscreen() ? null : props.tray)}
            <div
              class={() => cn(BOX, "@container/composer-field shrink", fullscreen() && "flex-1")}
            >
              {surface}
              <Show when={() => fullscreenButton() && !fullscreen()}>
                {/* Full screen controls share the text rail; the toolbar's disc keeps its own
                    corner. */}
                <div class={cn(BOX, "absolute top-0")} style={() => ({ right: px(railOffset()) })}>
                  <RailButton
                    label={text("composer.input.fullscreen")}
                    glyph={() => <Maximize2 size={railGlyph()} />}
                    press={() => session.setFullscreen(true)}
                  />
                </div>
              </Show>
            </div>
            {() => (fullscreen() ? null : untrack(toolbar))}
          </div>
        </div>
        <Show when={fullscreen}>
          {/* The send error rides the keyboard with Send; below the body it would sit behind it. */}
          <div
            class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col"
            style={{ "flex-shrink": "0", gap: "12px" }}
          >
            {() => {
              const error = props.error();
              return error ? <Alert>{error}</Alert> : null;
            }}
            <div class={cn(BOX, "items-end")}>{disc}</div>
          </div>
        </Show>
      </div>
    </div>
  );
}
