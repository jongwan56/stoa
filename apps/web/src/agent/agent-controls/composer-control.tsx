/**
 * The Composer's thinking and provider option controls. A choice opens its list; an on/off option
 * flips at a press in the toolbar and opens an on/off list in the model sheet. While a change the
 * control started is under way the control waits, and a failed change shows as a toast.
 */

import { text } from "@stoa/agent-core/i18n/text";
import type { Toaster } from "@stoa/agent-core/toast";
import { type Accessor, type Child, computed, For, Show, signal, untrack } from "@stoa/view";
import type { Icon } from "@/ui/icon";
import { Combobox, type ComboboxOption } from "../overlays/combobox";
import { Tooltip } from "../overlays/tooltip";
import { AgentControlTrigger, HIGHLIGHT_INK } from "./control";

export interface ControlChoice {
  value: string;
  label: string;
  description?: string;
}

interface ControlBase {
  id: string;
  title: string;
  glyph: Icon;
  highlight?: keyof typeof HIGHLIGHT_INK;
  /** What the control does; its title when it does not say. */
  tooltip?: string;
  accessibilityLabel?: string;
  testID?: string;
}

/** An on/off option. */
export interface ToggleControl extends ControlBase {
  type: "toggle";
  value: boolean;
  onChange(on: boolean): void | Promise<void>;
}

/** A choice among values. */
export interface SelectControl extends ControlBase {
  type: "select";
  value: string | null;
  choices: readonly ControlChoice[];
  onChange(value: string): void | Promise<void>;
  /** The toolbar draws the glyph alone, and names the value in the tooltip. */
  iconOnly?: boolean;
  showCaret?: boolean;
  minWidth?: number;
  renderOption?: (option: Accessor<ComboboxOption>) => Child;
}

export type ControlItem = ToggleControl | SelectControl;
export type ControlSurface = "toolbar" | "sheet";

/** How an item reads on its surface: its value's words, its tooltip and its list, if any. */
function reading(item: ControlItem, sheet: boolean) {
  const hint = item.tooltip ?? item.title;
  if (item.type === "toggle") {
    const on = text("agentControls.features.on");
    const off = text("agentControls.features.off");
    return {
      value: String(item.value),
      label: item.value ? on : off,
      tooltip: hint,
      // In the toolbar a press flips it; a sheet row lists both states.
      list: sheet
        ? [
            { id: "true", label: on },
            { id: "false", label: off },
          ]
        : null,
    };
  }
  const label = item.choices.find((choice) => choice.value === item.value)?.label ?? item.title;
  return {
    value: item.value ?? "",
    label,
    tooltip: item.iconOnly && !sheet ? `${item.title}: ${label}` : hint,
    list: item.choices.map(
      (choice): ComboboxOption => ({
        id: choice.value,
        label: choice.label,
        description: choice.description,
      }),
    ),
  };
}

interface ControlProps {
  item: Accessor<ControlItem>;
  surface: ControlSurface;
  disabled: Accessor<boolean>;
  open: Accessor<boolean>;
  onOpenChange(open: boolean): void;
  /** A toolbar control that acted at once, without a list. */
  onActionComplete?(): void;
  toast: Toaster;
}

export function ComposerControl(props: ControlProps): Child {
  const sheet = props.surface === "sheet";
  const shown = computed(() => reading(props.item(), sheet));
  const hasList = computed(() => shown().list !== null);
  const select = computed(() => {
    const item = props.item();
    return item.type === "select" ? item : null;
  });
  const busy = signal(false);
  const blocked = () => props.disabled() || busy();
  let button: HTMLButtonElement | null = null;

  const apply = (value?: string) => {
    if (untrack(props.disabled) || busy.peek()) return;
    const item = untrack(props.item);
    const fail = (cause: unknown) => props.toast.error(cause);
    try {
      const change =
        item.type === "select"
          ? item.onChange(value ?? "")
          : item.onChange(value === undefined ? !item.value : value === "true");
      if (!change) return;
      busy.set(true);
      void change.catch(fail).finally(() => busy.set(false));
    } catch (cause) {
      fail(cause);
    }
  };
  const press = () => {
    if (untrack(hasList)) props.onOpenChange(!untrack(props.open));
    else {
      apply();
      props.onActionComplete?.();
    }
  };

  const trigger = (bind?: (element: HTMLElement) => void) => (
    <AgentControlTrigger
      ref={(element) => {
        button = element;
        bind?.(element);
      }}
      surface={props.surface}
      icon={() => props.item().glyph}
      iconClass={() => {
        const highlight = props.item().highlight;
        return highlight ? HIGHLIGHT_INK[highlight] : undefined;
      }}
      label={() => props.item().title}
      value={() => shown().label}
      disabled={blocked}
      open={() => (hasList() ? props.open() : undefined)}
      pressed={() => {
        if (hasList()) return undefined;
        const item = props.item();
        return item.type === "toggle" ? item.value : undefined;
      }}
      showToolbarLabel={() => select() !== null && select()?.iconOnly !== true}
      showCaret={() => !sheet && select()?.showCaret === true}
      onPress={press}
      accessibilityLabel={() => props.item().accessibilityLabel ?? shown().tooltip}
      testID={untrack(props.item).testID}
    />
  );

  return [
    sheet ? (
      trigger()
    ) : (
      <Tooltip
        content={() => shown().tooltip}
        side="top"
        align="center"
        offset={8}
        enabledOnDesktop
        enabledOnMobile={false}
        disabled={blocked}
      >
        {({ ref }) => trigger(ref)}
      </Tooltip>
    ),
    <Show when={hasList}>
      <Combobox
        anchor={() => button}
        options={() => shown().list ?? []}
        value={() => shown().value}
        onSelect={apply}
        open={props.open}
        onOpenChange={props.onOpenChange}
        header={sheet ? () => ({ title: props.item().title }) : undefined}
        placement={sheet ? undefined : "above"}
        minWidth={() => select()?.minWidth}
        renderOption={untrack(select)?.renderOption}
      />
    </Show>,
  ];
}

/** A row of controls, one of which may have its list open. */
export function ComposerControls(props: {
  items: Accessor<readonly ControlItem[]>;
  surface: ControlSurface;
  disabled: Accessor<boolean>;
  openId: Accessor<string | null>;
  onOpenIdChange(id: string | null): void;
  onActionComplete?(): void;
  toast: Toaster;
}): Child {
  return (
    <For each={props.items} keyBy={(item) => item.id}>
      {(item) => (
        <ComposerControl
          item={item}
          surface={props.surface}
          disabled={props.disabled}
          open={() => props.openId() === item().id}
          onOpenChange={(open) => props.onOpenIdChange(open ? untrack(item).id : null)}
          onActionComplete={props.onActionComplete}
          toast={props.toast}
        />
      )}
    </For>
  );
}
