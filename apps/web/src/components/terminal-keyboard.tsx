import {
  type Accessor,
  batch,
  type Child,
  computed,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import {
  ArrowBigUp,
  ArrowBigUpDash,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  CornerDownLeft,
  Delete,
  Keyboard,
  MoreHorizontal,
} from "@/ui/icons";
import { uniqueId } from "@/ui/popup";
import { backTargetVisible, nativeBack } from "../native-back";
import { terminalKeyHaptic } from "../native-bridge";
import { type TerminalKeyOperation, terminalKeyLabel } from "../terminal-keyboard";
import "./terminal-keyboard.css";

type Props = {
  open: MaybeAccessor<boolean>;
  disabled: MaybeAccessor<boolean>;
  /** Controls that lead the keyboard's row while it is down and sit above its keys while up. */
  actions?: () => Child;
  onOpenChange: (open: boolean, native?: boolean) => void;
  onKey: (operation: TerminalKeyOperation) => void;
};

/** What a key press does; a held repeating key repeats exactly the press it began with. */
type Press = () => (() => void) | undefined;

/** The deeper fill of action and navigation keys, as on a phone keyboard, never an outline. */
const ACTION_FILL =
  "bg-[color-mix(in_oklch,var(--surface-muted),var(--foreground)_8%)] hover:bg-[color-mix(in_oklch,var(--surface-muted),var(--foreground)_8%)]";

/** How each kind of key differs from a letter key. */
const KEY_KINDS = {
  letter: "",
  /** Esc, Tab, Ctrl and Alt above the rows share the toolbar's width evenly. */
  toolbar: "flex-[1_1_0] text-control",
  navigation: ACTION_FILL,
  action: cn(ACTION_FILL, "text-control aria-pressed:bg-interactive-pressed"),
  space: "text-control",
  extra: "text-control",
  enter:
    "bg-primary text-primary-foreground hover:bg-primary active:bg-[var(--primary-pressed)] active:text-primary-foreground",
} as const;
type KeyKind = keyof typeof KEY_KINDS;

/** A key: a filled cap `--keyboard-key-height` tall, as wide as its units of the row. */
const KEY_CLASS =
  "h-(--keyboard-key-height) min-w-0 flex-[var(--key-units)_1_0] rounded-lg border border-transparent bg-surface-muted p-0 [font-family:var(--terminal-font-family)] text-draft touch-none hover:bg-surface-muted active:bg-interactive-pressed active:text-foreground aria-pressed:bg-interactive-selected aria-pressed:text-foreground aria-pressed:active:bg-interactive-pressed";

/** A tool beside the toolbar's keys. */
const TOOL_CLASS = "h-(--keyboard-key-height) min-w-0 flex-[1_1_0] px-2";

function Key(props: {
  children: Child;
  label: MaybeAccessor<string>;
  onPress: Press;
  units?: number;
  repeat?: boolean;
  pressed?: Accessor<boolean>;
  kind?: KeyKind;
  disabled: boolean;
}): Child {
  const disabled = props.disabled;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  window.addEventListener("blur", stop);
  document.addEventListener("visibilitychange", stop);
  onCleanup(() => {
    stop();
    window.removeEventListener("blur", stop);
    document.removeEventListener("visibilitychange", stop);
  });
  return (
    <Button
      variant="secondary"
      class={cn(KEY_CLASS, KEY_KINDS[props.kind ?? "letter"])}
      style={{ "--key-units": props.units ?? 4 }}
      aria-label={props.label}
      aria-pressed={props.pressed}
      disabled={disabled}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.button !== 0 || disabled) return;
        event.preventDefault();
        stop();
        event.currentTarget.setPointerCapture(event.pointerId);
        terminalKeyHaptic();
        const again = props.onPress();
        if (props.repeat) {
          const tick = () => {
            (again ?? props.onPress)();
            timer = setTimeout(tick, 65);
          };
          timer = setTimeout(tick, 400);
        }
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerLeave={stop}
      onPointerMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          stop();
      }}
      onClick={(event) => {
        if (event.detail === 0 && !disabled) {
          terminalKeyHaptic();
          props.onPress();
        }
      }}
    >
      {props.children}
    </Button>
  );
}

export function TerminalKeyboard(props: Props): Child {
  const id = uniqueId("terminal-keyboard");
  const open = computed(() => read(props.open));
  // A change of connection starts the keys over: modifiers, layout and held keys.
  const disabled = computed(() => read(props.disabled));
  let root: HTMLDivElement | undefined;
  nativeBack({
    enabled: open,
    priority: 10,
    available: () => backTargetVisible(root ?? null),
    dismiss: () => props.onOpenChange(false),
  });
  return (
    <div
      ref={(element) => {
        root = element;
      }}
      class="terminal-keyboard"
      data-open={() => String(open())}
    >
      <Show
        when={open}
        fallback={
          <div class="terminal-keyboard-trigger">
            {props.actions?.()}
            <Button
              variant="ghost"
              size="lg"
              class="ml-auto gap-2 px-3 text-caption"
              aria-expanded={false}
              aria-controls={id}
              disabled={disabled}
              onClick={() => props.onOpenChange(true)}
            >
              <Keyboard /> {text("terminal.keyboard.open")}
            </Button>
          </div>
        }
      >
        {props.actions ? <div class="terminal-keyboard-actions">{props.actions()}</div> : null}
        {() => (
          <KeyboardPanel
            disabled={disabled()}
            onKey={props.onKey}
            onOpenChange={props.onOpenChange}
            id={id}
          />
        )}
      </Show>
    </div>
  );
}

function KeyboardPanel(props: {
  disabled: boolean;
  onKey: Props["onKey"];
  onOpenChange: Props["onOpenChange"];
  id: string;
}): Child {
  const { disabled, id } = props;
  const shift = signal<"off" | "once" | "locked">("off");
  const ctrl = signal(false);
  const alt = signal(false);
  const layout = signal<"letters" | "numbers" | "symbols">("letters");
  const extended = signal(false);
  let lastShift = 0;
  const letters = computed(() => layout() === "letters");
  const label = (key: string) =>
    terminalKeyLabel(key, shift() === "once" || (shift() === "locked" && /^[a-z]$/.test(key)));
  const send = (key: string) => {
    const operation = {
      key: shift.peek() === "locked" && /^[a-z]$/.test(key) ? key.toUpperCase() : key,
      shift: shift.peek() === "once",
      ctrl: ctrl.peek(),
      alt: alt.peek(),
    };
    const press = () => {
      props.onKey(operation);
      batch(() => {
        shift.update((value) => (value === "locked" ? "locked" : "off"));
        ctrl.set(false);
        alt.set(false);
      });
    };
    press();
    return press;
  };
  const key = (value: string, content?: Child, units = 4, kind?: KeyKind) => (
    <Key
      label={value.length === 1 ? (value === " " ? "Space" : () => label(value)) : value}
      units={units}
      kind={kind}
      disabled={disabled}
      repeat={value === "Backspace" || value.startsWith("Arrow")}
      onPress={() => send(value)}
    >
      {content ?? (() => label(value))}
    </Key>
  );
  const characters = (text: string) => Array.from(text).map((value) => key(value));
  const changeLayout = (next: "letters" | "numbers" | "symbols") =>
    batch(() => {
      layout.set(next);
      shift.set("off");
      extended.set(false);
    });
  const toggle = (value: typeof ctrl) => () => {
    value.update((on) => !on);
    return undefined;
  };
  return (
    <fieldset id={id} class="min-w-0" aria-label={text("terminal.keyboard.label")}>
      <div class="terminal-keyboard-toolbar">
        {key("Escape", "Esc", undefined, "toolbar")}
        {key("Tab", "Tab", undefined, "toolbar")}
        <Key label="Ctrl" kind="toolbar" pressed={ctrl} disabled={disabled} onPress={toggle(ctrl)}>
          Ctrl
        </Key>
        <Key label="Alt" kind="toolbar" pressed={alt} disabled={disabled} onPress={toggle(alt)}>
          Alt
        </Key>
        <Button
          variant="ghost"
          class={TOOL_CLASS}
          aria-label={text("terminal.keyboard.moreKeys")}
          aria-expanded={() => extended()}
          aria-controls={`${id}-extra`}
          onClick={() => extended.update((on) => !on)}
        >
          <MoreHorizontal />
        </Button>
        <Button
          variant="ghost"
          class={TOOL_CLASS}
          aria-label={text("terminal.keyboard.systemKeyboard")}
          onClick={() => props.onOpenChange(false, true)}
        >
          <Keyboard />
        </Button>
        <Button
          variant="ghost"
          class={TOOL_CLASS}
          aria-label={text("terminal.keyboard.hide")}
          onClick={() => props.onOpenChange(false)}
        >
          <ChevronDown />
        </Button>
      </div>
      <div class="terminal-keyboard-rows" data-layout={layout}>
        <fieldset
          class="terminal-keyboard-row"
          aria-label={text("terminal.keyboard.navigationKeys")}
        >
          {key("/", undefined, undefined, "navigation")}
          {key("-", undefined, undefined, "navigation")}
          {key("ArrowLeft", <ArrowLeft />, undefined, "navigation")}
          {key("ArrowDown", <ArrowDown />, undefined, "navigation")}
          {key("ArrowUp", <ArrowUp />, undefined, "navigation")}
          {key("ArrowRight", <ArrowRight />, undefined, "navigation")}
        </fieldset>
        <Show
          when={extended}
          fallback={[
            <div class="terminal-keyboard-row">
              {() =>
                characters(
                  layout() === "letters"
                    ? "qwertyuiop"
                    : layout() === "numbers"
                      ? "1234567890"
                      : "[]{}#%^*+=",
                )
              }
            </div>,
            <div
              class={() => cn("terminal-keyboard-row", letters() && "terminal-keyboard-home-row")}
            >
              {() =>
                characters(
                  layout() === "letters"
                    ? "asdfghjkl"
                    : layout() === "numbers"
                      ? '-/:;()$&@"'
                      : "_\\|~`<>$&@",
                )
              }
            </div>,
            <div class="terminal-keyboard-row">
              <Show
                when={letters}
                fallback={
                  <Key
                    label={() =>
                      layout() === "numbers"
                        ? text("terminal.keyboard.symbolsLayout")
                        : text("terminal.keyboard.numbersLayout")
                    }
                    units={5.5}
                    kind="action"
                    disabled={disabled}
                    onPress={() => {
                      changeLayout(layout.peek() === "numbers" ? "symbols" : "numbers");
                      return undefined;
                    }}
                  >
                    {() => (layout() === "numbers" ? "=\\<" : "123")}
                  </Key>
                }
              >
                <Key
                  label={() =>
                    shift() === "locked" ? text("terminal.keyboard.capsLock") : "Shift"
                  }
                  units={5.5}
                  kind="action"
                  pressed={() => shift() !== "off"}
                  disabled={disabled}
                  onPress={() => {
                    const now = performance.now();
                    const current = shift.peek();
                    shift.set(
                      current === "off"
                        ? "once"
                        : current === "once" && now - lastShift < 350
                          ? "locked"
                          : "off",
                    );
                    lastShift = now;
                    return undefined;
                  }}
                >
                  {() => (shift() === "locked" ? <ArrowBigUpDash /> : <ArrowBigUp />)}
                </Key>
              </Show>
              {() =>
                characters(
                  layout() === "letters" ? "zxcvbnm" : layout() === "numbers" ? ".,?!'" : "^%*!#",
                )
              }
              {key("Backspace", <Delete />, 5.5, "action")}
            </div>,
          ]}
        >
          <div class="terminal-keyboard-extra" id={`${id}-extra`}>
            {[
              "Home",
              "End",
              "PageUp",
              "PageDown",
              "Insert",
              "Delete",
              ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
            ].map((value) =>
              key(
                value,
                value === "PageUp" ? "PgUp" : value === "PageDown" ? "PgDn" : value,
                undefined,
                "extra",
              ),
            )}
          </div>
        </Show>
        <div class="terminal-keyboard-row">
          <Key
            label={() =>
              extended() || layout() !== "letters"
                ? text("terminal.keyboard.lettersLayout")
                : text("terminal.keyboard.numbersAndSymbolsLayout")
            }
            units={6}
            kind="action"
            disabled={disabled}
            onPress={() => {
              changeLayout(extended.peek() || layout.peek() !== "letters" ? "letters" : "numbers");
              return undefined;
            }}
          >
            {() => (extended() || layout() !== "letters" ? "ABC" : "?123")}
          </Key>
          {key(",", undefined, 4)}
          {key(" ", "space", 20, "space")}
          {key(".", undefined, 4)}
          {key("Enter", <CornerDownLeft />, 6, "enter")}
        </div>
      </div>
    </fieldset>
  );
}
