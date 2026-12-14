/**
 * The mode control: the chosen mode's glyph and name, and a list of the modes, each with its glyph,
 * that searches by the shown name or the runtime's own.
 */
import { modeGlyph, modeSkipsApprovals } from "@stoa/agent-core/agent-controls/icons";
import { formatAgentModeLabel } from "@stoa/agent-core/agent-controls/labels";
import { controlHint } from "@stoa/agent-core/control-selection";
import { text } from "@stoa/agent-core/i18n/text";
import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import type { AgentMode } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, Show, signal, untrack } from "@stoa/view";
import { Combobox, ComboboxItem, type ComboboxOption, hasOptionSearch } from "../overlays/combobox";
import { Tooltip } from "../overlays/tooltip";
import { AgentControlTrigger, toolbarLayout } from "./control";
import { glyphIcon } from "./glyphs";

/** The modes an agent offers and the one it is in. */
export interface ModeChoice {
  provider: string;
  definitions: ProviderPresentation[];
  modes: AgentMode[];
  selected: string | null | undefined;
  choose(modeId: string): void;
  disabled?: boolean;
  /** Nobody chose the mode: it shows as the agent's default. */
  isDefault?: boolean;
}

export function selectedMode({ modes, selected }: ModeChoice): AgentMode | undefined {
  return modes.find(({ id }) => id === selected) ?? modes[0];
}

export function AgentModeControl(props: {
  mode: Accessor<ModeChoice>;
  surface?: "toolbar" | "sheet";
  /** The list closed: the Composer takes the cursor back. */
  onClose?(): void;
}): Child {
  const surface = props.surface ?? "toolbar";
  const layout = toolbarLayout();
  const open = signal(false);
  const query = signal("");
  let anchor: HTMLElement | null = null;

  const entries = computed(() => {
    const { modes, provider, definitions } = props.mode();
    return modes.map((mode) => {
      const label = formatAgentModeLabel(mode, provider);
      return {
        id: mode.id,
        label,
        glyph: glyphIcon(modeGlyph(provider, mode, definitions)),
        searched: [label.toLowerCase(), mode.label.toLowerCase()],
      };
    });
  });
  const current = computed(() => selectedMode(props.mode()));
  const warningInk = () => {
    const { provider, definitions } = props.mode();
    const mode = current();
    return mode && modeSkipsApprovals(provider, mode, definitions) ? "text-warning" : undefined;
  };
  const searchable = computed(() => hasOptionSearch(entries().length));
  const listed = computed((): ComboboxOption[] => {
    const wanted = searchable() ? query().trim().toLowerCase() : "";
    return entries()
      .filter(({ searched }) => !wanted || searched.some((name) => name.includes(wanted)))
      .map(({ id, label }) => ({ id, label }));
  });
  const shownLabel = () => {
    const mode = current();
    const label = mode ? formatAgentModeLabel(mode, props.mode().provider) : "";
    return props.mode().isDefault && label
      ? text("agentControls.defaultValue", { value: label })
      : label;
  };

  const setOpen = (next: boolean) => {
    const closing = open.peek() && !next;
    open.set(next);
    if (!next) query.set("");
    if (closing) props.onClose?.();
  };
  const choose = (id: string) => {
    untrack(props.mode).choose(id);
    setOpen(false);
  };

  const header = {
    title: text("agentControls.mode.title"),
    search: {
      onChange: (value: string) => query.set(value),
      placeholder: text("agentControls.mode.searchPlaceholder"),
      testID: "mode-search-input",
    },
  };
  const glyphs = computed(() => new Map(entries().map((entry) => [entry.id, entry.glyph])));

  return (
    <Show when={current}>
      <Tooltip
        content={controlHint("mode")}
        side="top"
        align="center"
        offset={8}
        enabledOnDesktop
        enabledOnMobile={false}
        disabled={() => Boolean(props.mode().disabled)}
      >
        {({ ref }) => (
          <AgentControlTrigger
            ref={(element) => {
              anchor = element;
              ref(element);
            }}
            surface={surface}
            icon={() => glyphs().get(current()?.id ?? "") ?? glyphIcon("bot")}
            iconClass={warningInk}
            label={header.title}
            labelClass={warningInk}
            value={shownLabel}
            showToolbarLabel={() => layout().presentation.showModeLabel}
            showCaret={() => surface === "toolbar" && layout().presentation.showCarets}
            disabled={() => Boolean(props.mode().disabled)}
            open={open}
            onPress={() => setOpen(!open.peek())}
            accessibilityLabel={() =>
              text("agentControls.mode.selectWithValue", { value: shownLabel() })
            }
            testID="mode-control"
          />
        )}
      </Tooltip>
      <Combobox
        anchor={() => anchor}
        options={listed}
        value={() => current()?.id ?? ""}
        open={open}
        onOpenChange={setOpen}
        onSelect={choose}
        header={() => (searchable() ? header : { title: header.title })}
        searchable={false}
        placement="above"
        minWidth={260}
        renderOption={(option) => {
          const Glyph = untrack(glyphs).get(untrack(option).id);
          return (
            <ComboboxItem
              label={() => option().label}
              leadingSlot={Glyph ? <Glyph size={16} /> : undefined}
            />
          );
        }}
      />
    </Show>
  );
}
