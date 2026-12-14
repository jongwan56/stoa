/**
 * The toolbar's model control: the provider's mark and the chosen model, opening the model list
 * above it. The list opens on the chosen model's provider; choosing a model closes it.
 */

import { controlHint } from "@stoa/agent-core/control-selection";
import type { GlyphStyle } from "@stoa/agent-core/controls-layout";
import { text } from "@stoa/agent-core/i18n/text";
import type { ProviderChoice } from "@stoa/agent-core/provider-picker";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import type { AgentProvider } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, signal, untrack } from "@stoa/view";
import { ChevronDown } from "@/ui/icons";
import { Combobox, ComboboxTrigger } from "../overlays/combobox";
import { Tooltip } from "../overlays/tooltip";
import { ModelBrowser, modelBrowser } from "./model-browser";
import { ProviderMark } from "./provider-mark";

export interface ModelPicker {
  providers: Accessor<readonly ProviderChoice[]>;
  provider: Accessor<string>;
  model: Accessor<string>;
  loading: Accessor<boolean>;
  serverId: Accessor<string | null>;
  isDefault: Accessor<boolean | undefined>;
  disabled: Accessor<boolean>;
  choose(provider: AgentProvider, modelId: string): void;
  /** The list opened: a stale catalog loads again. */
  opened?(): void;
  /** The list closed: the Composer takes the cursor back. */
  closed?(): void;
  retry?(provider: AgentProvider): void;
  retrying?: Accessor<boolean>;
}

export function CombinedModelSelector(props: {
  picker: ModelPicker;
  glyph: Accessor<GlyphStyle>;
  showCaret: Accessor<boolean>;
}): Child {
  const { picker } = props;
  const browser = modelBrowser(picker);
  const open = signal(false);
  let anchor: HTMLElement | null = null;

  const show = (next: boolean) => {
    if (open.peek() === next) return;
    open.set(next);
    if (next) {
      browser.prepareToOpen();
      picker.opened?.();
    } else {
      browser.reset();
      picker.closed?.();
    }
  };
  const named = () => {
    const label = browser.chosenLabel();
    return text("modelSelector.selectedModel", {
      model: picker.isDefault() ? text("agentControls.defaultValue", { value: label }) : label,
    });
  };

  return [
    <Tooltip content={controlHint("model")} offset={8} disabled={picker.disabled}>
      {({ ref }) => (
        <ComboboxTrigger
          accessibilityLabel={named}
          testID="combined-model-selector"
          ref={(element) => {
            anchor = element;
            ref(element);
          }}
          open={open}
          disabled={picker.disabled}
          onPress={() => show(!open.peek())}
          chevron={null}
        >
          {() =>
            picker.provider().trim() ? (
              <ProviderMark
                provider={picker.provider}
                serverId={picker.serverId}
                size={() => props.glyph().size ?? ICON_SIZE.md}
                tone={untrack(props.glyph).tone}
              />
            ) : null
          }
          <span class="min-w-0 shrink truncate font-normal text-muted-foreground">
            {browser.triggerLabel}
          </span>
          {() => (props.showCaret() ? <ChevronDown class="text-muted-foreground" /> : null)}
        </ComboboxTrigger>
      )}
    </Tooltip>,
    <Combobox
      anchor={() => anchor}
      open={open}
      onOpenChange={show}
      options={[]}
      value=""
      onSelect={() => {}}
      header={browser.header}
      placement="above"
      minWidth={360}
      lockWidth
      height={browser.height}
      popoverScrolls={false}
      sheetScrolls={untrack(browser.page).kind !== "provider"}
    >
      <ModelBrowser
        state={browser}
        onSelect={(provider, id) => {
          picker.choose(provider, id);
          show(false);
        }}
        onRetry={picker.retry}
        retrying={picker.retrying}
      />
    </Combobox>,
  ];
}
