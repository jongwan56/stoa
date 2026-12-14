import { hardwareKeyboardPresent } from "@stoa/agent-core/hardware-keyboard";
import { text } from "@stoa/agent-core/i18n/text";
import {
  appSettings,
  type ConversationDetail,
  type PaneSettings,
  type SendKey,
  type SendWhileBusy,
} from "@stoa/agent-core/pane-settings";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import { type Accessor, type Child, untrack } from "@stoa/view";
import { SettingsGroup, SettingsRow } from "@/components/settings-group";
import { SettingSwitch } from "../controls/switch";
import { DropdownTrigger } from "../overlays/dropdown-trigger";
import { Menu, MenuContent, MenuItem } from "../overlays/menu";

type Settings = ReturnType<typeof appSettings>;

let groups = 0;
/** An ID of its own for a section's title, which names the section. */
const titleId = () => `conversation-settings-${++groups}`;

/**
 * The settings of the Agent Panes Stoa embeds: how much of an agent's work the conversation
 * shows, how the Composer sends, and the file editor's keys. They live in this browser's settings
 * store, which every Pane reads, and show once the stored values are read.
 */
export function ConversationSettings(): Child {
  const settings = appSettings();
  return () =>
    settings.loading()
      ? null
      : untrack(() => (
          <div class="grid gap-8">
            <DetailSettings settings={settings} />
            <SendSettings settings={settings} />
            <EditorSettings settings={settings} />
          </div>
        ));
}

/** A setting's current value, followed as it is saved. */
const stored =
  <K extends keyof PaneSettings>(settings: Settings, key: K): Accessor<PaneSettings[K]> =>
  () =>
    settings.settings()[key];

/** Saves one setting; the store keeps the rest. */
const saver =
  <K extends keyof PaneSettings>(settings: Settings, key: K) =>
  (value: PaneSettings[K]) =>
    void settings.update({ [key]: value } as Partial<PaneSettings>);

const DISPLAYS: readonly ConversationDetail[] = ["full", "collapseToolCalls", "collapseTurns"];

function DetailSettings(props: { settings: Settings }): Child {
  return (
    <SettingsGroup id={titleId()} title={text("settings.appearance.detailLevel.title")}>
      <OnOffRow
        label={text("settings.general.autoExpandReasoning.label")}
        description={text("settings.general.autoExpandReasoning.description")}
        value={stored(props.settings, "autoExpandReasoning")}
        onChange={saver(props.settings, "autoExpandReasoning")}
      />
      <ChoiceRow
        label={text("settings.general.chatDisplay.label")}
        description={text("settings.general.chatDisplay.description")}
        value={stored(props.settings, "chatDisplay")}
        options={DISPLAYS.map((value) => ({
          value,
          label: text(`settings.general.chatDisplay.options.${value}`),
        }))}
        onChange={saver(props.settings, "chatDisplay")}
      />
    </SettingsGroup>
  );
}

const SHORTCUTS: readonly SendKey[] = ["enter", "mod-enter"];
const BEHAVIORS: readonly SendWhileBusy[] = ["interrupt", "steer", "queue"];

function SendSettings(props: { settings: Settings }): Child {
  const modifier = onMac() ? "⌘" : "Ctrl";
  const shortcut = stored(props.settings, "sendShortcut");
  const behavior = stored(props.settings, "sendBehavior");
  // Telling the two shortcuts apart takes a keyboard with a physical Enter.
  const describe = () => {
    const words =
      hardwareKeyboardPresent() && shortcut() === "mod-enter"
        ? "commandEnterDescriptions"
        : "descriptions";
    return text(`settings.general.defaultSend.${words}.${behavior()}`, { modifier });
  };
  return (
    <SettingsGroup id={titleId()} title={text("settings.general.sending")}>
      {() =>
        hardwareKeyboardPresent()
          ? untrack(() => (
              <ChoiceRow
                label={text("settings.general.sendShortcut.label")}
                value={shortcut}
                options={SHORTCUTS.map((value) => ({
                  value,
                  label: text(`settings.general.sendShortcut.options.${value}`, { modifier }),
                }))}
                onChange={saver(props.settings, "sendShortcut")}
              />
            ))
          : null
      }
      <ChoiceRow
        label={text("settings.general.defaultSend.label")}
        description={describe}
        value={behavior}
        options={BEHAVIORS.map((value) => ({
          value,
          label: text(`settings.general.defaultSend.options.${value}`),
        }))}
        onChange={saver(props.settings, "sendBehavior")}
      />
    </SettingsGroup>
  );
}

function EditorSettings(props: { settings: Settings }): Child {
  return (
    <SettingsGroup id={titleId()} title={text("settings.editor.title")}>
      <OnOffRow
        label={text("settings.editor.vimKeybindings")}
        description={text("settings.editor.vimHint")}
        value={stored(props.settings, "vimKeybindings")}
        onChange={saver(props.settings, "vimKeybindings")}
      />
    </SettingsGroup>
  );
}

/**
 * A setting that is on or off, its switch named by the row's label. The switch stays at the row's
 * end on narrow screens.
 */
function OnOffRow(props: {
  label: string;
  description: string;
  value: Accessor<boolean>;
  onChange(value: boolean): void;
}): Child {
  return (
    <SettingsRow label={props.label} description={props.description}>
      <SettingSwitch
        value={props.value}
        onChange={(value) => props.onChange(value)}
        label={props.label}
      />
    </SettingsRow>
  );
}

/**
 * A setting with one of several values, chosen in a menu that opens below its control and aligns
 * with the control's end. The trigger stays at the row's end on narrow screens so its menu has
 * room to open there. Its accessible name includes the label and the checked value.
 */
function ChoiceRow<Value extends string>(props: {
  label: string;
  description?: Child;
  value: Accessor<Value>;
  options: readonly { value: Value; label: string }[];
  onChange(value: Value): void;
}): Child {
  const chosen = () => {
    const value = props.value();
    return props.options.find((option) => option.value === value)?.label ?? value;
  };
  return (
    <SettingsRow label={props.label} description={props.description} stack={false}>
      <Menu>
        <DropdownTrigger accessibilityLabel={() => `${props.label}: ${chosen()}`}>
          {chosen}
        </DropdownTrigger>
        <MenuContent side="bottom" align="end" width={220}>
          {props.options.map((option) => (
            <MenuItem
              selected={() => props.value() === option.value}
              onSelect={() => props.onChange(option.value)}
            >
              {option.label}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </SettingsRow>
  );
}
