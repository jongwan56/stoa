import { paneShortcuts } from "@stoa/agent-core/pane-shortcuts";
import { writeKeys } from "@stoa/agent-core/shortcut-labels";
import type { Child } from "@stoa/view";
import { text } from "@/i18n/text";
import { Kbd } from "@/ui/kbd";
import { APP_SHORTCUTS, shortcutEnvironment, shortcutLabel } from "../app-shortcuts";
import { SettingsGroup, SettingsRow } from "./settings-group";

const GROUPS = {
  workspace: text("shortcuts.groups.workspace"),
  pane: text("shortcuts.groups.pane"),
  agent: text("shortcuts.groups.agent"),
} satisfies Record<(typeof APP_SHORTCUTS)[number]["group"], string>;

function KeyChord(props: { steps: readonly string[] }): Child {
  return props.steps.length ? (
    <span class="inline-flex flex-wrap items-center justify-end gap-1 text-code">
      {props.steps.map((step, index) => (
        <>
          {index > 0 ? "→" : null}
          <Kbd>{step}</Kbd>
        </>
      ))}
    </span>
  ) : (
    <span class="text-meta text-muted-foreground">{text("shortcuts.unassigned")}</span>
  );
}

export function ShortcutSettings(): Child {
  const environment = shortcutEnvironment();
  return (
    <div class="grid gap-8">
      {Object.entries(GROUPS).map(([group, title]) => (
        <SettingsGroup id={`settings-shortcuts-${group}`} title={title}>
          {APP_SHORTCUTS.filter((entry) => entry.group === group).map((entry) => (
            <SettingsRow label={entry.label} stack={false}>
              <KeyChord steps={shortcutLabel(entry.action, environment).split(" → ")} />
            </SettingsRow>
          ))}
        </SettingsGroup>
      ))}
      <SettingsGroup id="settings-shortcuts-agent-pane" title={text("shortcuts.groups.agentPane")}>
        {() =>
          paneShortcuts(environment.mac).map(({ label, chord }) => (
            <SettingsRow label={label} stack={false}>
              <KeyChord steps={chord.map((step) => writeKeys(step, environment.mac))} />
            </SettingsRow>
          ))
        }
      </SettingsGroup>
    </div>
  );
}
