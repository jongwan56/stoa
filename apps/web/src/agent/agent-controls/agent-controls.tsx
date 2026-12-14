/**
 * The Composer's agent controls. A running agent's (`AgentControls`) ask its Host to change the
 * model, effort, mode and provider options; a new agent's draft (`DraftAgentControls`) change what
 * the first send creates with. Every choice saves as the default automatically
 * (`native-settings`). The toolbar measures its width and, as it narrows, drops carets and labels, gathers the provider options behind one control, and last folds
 * the controls into the model control's sheet. A compact Composer always folds, keeping a warning
 * beside the model for a mode that skips approvals. Folding or unfolding closes what was open.
 */

import { modeSkipsApprovals } from "@stoa/agent-core/agent-controls/icons";
import {
  formatAgentModeLabel,
  formatThinkingOptionLabel,
} from "@stoa/agent-core/agent-controls/labels";
import {
  type FeatureControls,
  isSpeedOverrideReset,
  selectValue,
} from "@stoa/agent-core/agent-controls/option-controls";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import type { DraftControls } from "@stoa/agent-core/composer/agent-controls/types";
import type { ToolbarContents } from "@stoa/agent-core/composer-density";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { agentModelChoice, catalogEntry } from "@stoa/agent-core/control-selection";
import { text } from "@stoa/agent-core/i18n/text";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { readProviderCatalog } from "@stoa/agent-core/provider-catalog";
import { type ProviderChoice, providerChoices } from "@stoa/agent-core/provider-picker";
import { presentProvider } from "@stoa/agent-core/provider-presentation";
import { filterSelectableModels } from "@stoa/agent-core/provider-selection/model-catalog";
import type { Toaster } from "@stoa/agent-core/toast";
import { toastProviderNotice } from "@stoa/agent-core/utils/provider-notice-toast";
import type { AgentProvider, AgentProviderNotice } from "@stoa/agent-protocol/agent-types";
import type { NativeSettingsChoices } from "@stoa/agent-protocol/host-wire";
import { type Accessor, type Child, computed, Show, signal, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Settings2 } from "@/ui/icons";
import { surfaceActive } from "@/ui/surface";
import { Button } from "../controls/button";
import { ModalSheet } from "../overlays/sheet";
import { CombinedModelSelector, type ModelPicker } from "./combined-model-selector";
import { ComposerControls } from "./composer-control";
import { glyphInk, ToolbarGlyph, ToolbarLayoutContext } from "./control";
import { type EffortChoice, effortItem, featureItems } from "./control-items";
import { dismissKeyboard } from "./dismiss-keyboard";
import { featureChoiceLabel, featureLabel } from "./feature-labels";
import { AgentModeControl, type ModeChoice, selectedMode } from "./mode-control";
import { CompactModelSheet } from "./model-sheet";
import { nativeSettings } from "./native-settings";
import { toolbarDensity } from "./toolbar-width";

/** The model the controls show and how to change it. */
interface ModelState {
  provider: string;
  modelId: string;
  providers: readonly ProviderChoice[];
  loading: boolean;
  serverId: string | null;
  /** Nobody chose the model: it shows as the agent's default. */
  isDefault?: boolean;
  choose(modelId: string): void;
  /** A new agent's draft may switch provider with its model. */
  chooseWithProvider?(provider: AgentProvider, modelId: string): void;
  opened?(): void;
  retry?(provider: AgentProvider): void;
  retrying: boolean;
}

/** The efforts the model offers and the one chosen. */
interface EffortState {
  options: readonly { id: string; label: string }[] | null;
  selected?: string;
  isDefault?: boolean;
  choose(id: string): void;
}

/** What the Composer gives its controls besides the agent's own state. */
export interface ControlsHost {
  toast: Toaster;
  /** A list or sheet closed: the Composer takes the cursor back. */
  closed?(): void;
}

function ControlsPanel(props: {
  model: Accessor<ModelState>;
  effort: Accessor<EffortState>;
  options: Accessor<FeatureControls | undefined>;
  mode: Accessor<ModeChoice | null>;
  disabled: Accessor<boolean>;
  /** Whether the Composer is compact, which folds the controls; the screen's size decides else. */
  compactComposer: Accessor<boolean | undefined>;
  canSwitchProvider: boolean;
  host: ControlsHost;
}): Child {
  const { host } = props;
  const compactScreen = computed(() => isNarrowWindow());
  const featuresOpen = signal(false);
  const openList = signal<string | null>(null);
  const provider = () => props.model().provider;
  const bypassModeLabel = computed(() => {
    const choice = props.mode();
    if (!choice) return null;
    const mode = selectedMode(choice);
    return mode && modeSkipsApprovals(choice.provider, mode, choice.definitions)
      ? formatAgentModeLabel(mode, choice.provider)
      : null;
  });

  const presence = computed(
    (): ToolbarContents => {
      const source = props.options();
      return {
        hasModel: true,
        hasThinking: Boolean(props.effort().options?.length),
        hasMode: props.mode() !== null,
        skipsApprovals: bypassModeLabel() !== null,
        fontScale: 1,
        features: (source?.controls ?? []).map((control) => {
          if (control.type === "toggle") return { type: "toggle" };
          if (control.desktopTrigger === "icon") return { type: "select", label: null };
          const value = selectValue(control, source?.options ?? {});
          const choice = control.choices.find((candidate) => candidate.value === value);
          return {
            type: "select",
            label: choice
              ? featureChoiceLabel(provider(), control, choice)
              : featureLabel(provider(), control),
          };
        }),
      };
    },
    {
      equals: (a, b) =>
        a.hasModel === b.hasModel &&
        a.hasThinking === b.hasThinking &&
        a.hasMode === b.hasMode &&
        a.skipsApprovals === b.skipsApprovals &&
        a.fontScale === b.fontScale &&
        a.features.length === b.features.length &&
        a.features.every((left, index) => {
          const right = b.features[index];
          return (
            right !== undefined &&
            left.type === right.type &&
            (left.type === "toggle" || (right.type === "select" && left.label === right.label))
          );
        }),
    },
  );
  const toolbar = toolbarDensity({
    compactScreen,
    compactComposer: () => props.compactComposer() ?? compactScreen(),
    controls: presence,
    onFold: () => {
      featuresOpen.set(false);
      openList.set(null);
    },
  });
  const presentation = () => toolbar.layout().presentation;
  const folded = computed(() => presentation().foldControls);

  const effort = computed((): EffortChoice | null => {
    const { options, selected, isDefault, choose } = props.effort();
    if (!options?.length) return null;
    const labelled = options.map(({ id, label }) => ({
      id,
      label: formatThinkingOptionLabel({ id, label }),
    }));
    const current = labelled.find(({ id }) => id === selected) ?? labelled[0];
    const label = current?.label ?? text("agentControls.thinking.unknown");
    return {
      levels: labelled,
      selected,
      shown: isDefault ? text("agentControls.defaultValue", { value: label }) : label,
      choose,
    };
  });
  const surface = () => (folded() ? "sheet" : "toolbar");
  const thinkingItems = computed(() => {
    const choice = effort();
    return choice ? [effortItem(choice, presentation(), surface())] : [];
  });
  const featureControls = computed(() => {
    const options = props.options();
    return options ? featureItems(provider(), options) : [];
  });

  const picker: ModelPicker = {
    providers: () => props.model().providers,
    provider,
    model: () => props.model().modelId,
    loading: () => props.model().loading,
    serverId: () => props.model().serverId,
    isDefault: () => props.model().isDefault,
    disabled: props.disabled,
    choose(choice, id) {
      const model = untrack(props.model);
      if (model.chooseWithProvider) model.chooseWithProvider(choice, id);
      else if (untrack(folded) || choice === model.provider) model.choose(id);
    },
    opened: () => untrack(props.model).opened?.(),
    closed: host.closed,
    retry: (choice) => untrack(props.model).retry?.(choice),
    retrying: () => props.model().retrying,
  };
  const rows = {
    disabled: props.disabled,
    openId: openList,
    toast: host.toast,
  };
  const listOpened = (id: string | null) => openList.set(id);
  const toolbarListOpened = (id: string | null) => {
    openList.set(id);
    if (id === null) host.closed?.();
  };

  const sheetControls = (
    <CompactModelSheet
      picker={picker}
      effortLabel={() => effort()?.shown ?? null}
      glyphs={() => toolbar.layout().glyphs}
      sizing={toolbar.sizing}
      showLabels={() => presentation().showModelLabel}
      bypassModeLabel={bypassModeLabel}
      canSwitchProvider={props.canSwitchProvider}
    >
      <div data-testid="agent-controls-combined-sheet-controls" class="grid gap-1">
        <ComposerControls
          {...rows}
          onOpenIdChange={listOpened}
          surface="sheet"
          items={thinkingItems}
        />
        <Show when={props.mode}>{(mode) => <AgentModeControl mode={mode} surface="sheet" />}</Show>
        <ComposerControls
          {...rows}
          onOpenIdChange={listOpened}
          surface="sheet"
          items={featureControls}
        />
      </div>
    </CompactModelSheet>
  );

  const gathered = computed(() => presentation().aggregateFeatures && featureControls().length > 0);
  const features = () =>
    gathered() ? (
      [
        <Button
          variant="ghost"
          size="sm"
          disabled={props.disabled}
          testID="agent-controls-features"
          accessibilityLabel={text("agentControls.features.open")}
          onPress={() => {
            dismissKeyboard();
            featuresOpen.set(true);
          }}
          leftIcon={() => (
            <ToolbarGlyph class={() => glyphInk(toolbar.layout().glyphs.icon)}>
              {() => <Settings2 size={toolbar.layout().glyphs.icon.size} />}
            </ToolbarGlyph>
          )}
        />,
        <ModalSheet
          testID="agent-features-sheet"
          open={featuresOpen}
          onClose={() => {
            featuresOpen.set(false);
            if (!untrack(folded)) host.closed?.();
          }}
          header={{ title: text("agentControls.features.title") }}
        >
          <ComposerControls
            {...rows}
            onOpenIdChange={listOpened}
            surface="sheet"
            items={featureControls}
          />
        </ModalSheet>,
      ]
    ) : (
      <ComposerControls
        {...rows}
        onOpenIdChange={toolbarListOpened}
        surface="toolbar"
        items={featureControls}
        onActionComplete={host.closed}
      />
    );

  return (
    <ToolbarLayoutContext.Provider value={toolbar.layout}>
      <div class="focus-gutter flex min-w-0 flex-1 overflow-hidden">
        <div
          data-testid="agent-controls-toolbar"
          class={() =>
            cn("flex min-w-0 flex-1 items-center", toolbar.sizing() === "touch" ? "gap-0" : "gap-1")
          }
          ref={toolbar.attach}
        >
          {() =>
            folded()
              ? sheetControls
              : [
                  <CombinedModelSelector
                    picker={picker}
                    glyph={() => toolbar.layout().glyphs.label}
                    showCaret={() => presentation().showCarets}
                  />,
                  <ComposerControls
                    {...rows}
                    onOpenIdChange={toolbarListOpened}
                    surface="toolbar"
                    items={thinkingItems}
                  />,
                  <Show when={props.mode}>
                    {(mode) => <AgentModeControl mode={mode} onClose={host.closed} />}
                  </Show>,
                  features,
                ]
          }
        </div>
      </div>
    </ToolbarLayoutContext.Provider>
  );
}

/** Saves a choice into the agent's own settings, unless the Pane keeps choices for the session. */
function choiceSaver(provider: () => string | null, canSave: Accessor<boolean>) {
  const settings = nativeSettings();
  return (choices: NativeSettingsChoices) => {
    if (!untrack(canSave)) return;
    settings?.save(untrack(provider), choices);
  };
}

/** Saves a provider option: native options when the provider saves, and ACP Auto Accept on the Host. */
function optionSaver(provider: () => string | null, canSaveNative: Accessor<boolean>) {
  const settings = nativeSettings();
  return (key: string, value: unknown) => {
    if (isSpeedOverrideReset(key, value) || (!untrack(canSaveNative) && key !== "auto_accept"))
      return;
    return settings?.save(untrack(provider), { options: { [key]: value } });
  };
}

/** A running agent's controls; nothing until the Pane knows the agent. */
export function AgentControls(props: {
  model: PaneModel;
  agentId: string;
  compactComposer: Accessor<boolean | undefined>;
  host: ControlsHost;
}): Child {
  const { model, agentId, host } = props;
  const agent = () => model.agent(agentId);
  const client = () => model.client();
  const provider = () => agent()?.provider ?? null;
  const catalog = readProviderCatalog({
    model,
    cwd: () => agent()?.cwd,
    active: surfaceActive(),
  });
  const entry = computed(() => catalogEntry(catalog.entries(), provider()));
  const canSaveNative = computed(
    () => agent()?.capabilities?.supportsNativeSettings ?? entry()?.supportsNativeSettings ?? true,
  );
  const saveNative = choiceSaver(provider, canSaveNative);
  const saveOption = optionSaver(provider, canSaveNative);
  const providers = computed(() => {
    const found = entry();
    return found ? providerChoices([found]) : [];
  });
  const choice = computed(() => {
    const running = agent();
    return agentModelChoice({
      models: filterSelectableModels(entry()?.models ?? null),
      runningModel: running?.runtimeInfo?.model,
      askedModel: running?.model,
      runningEffort: running?.runtimeInfo?.thinkingOptionId,
      askedEffort: running?.thinkingOptionId,
    });
  });

  /** Asks the Host for a change; once it is made, says what the agent noticed and saves it. */
  const change = async (
    request: string,
    persist: () => void | Promise<void>,
    send: (client: StoaDaemonClient) => Promise<AgentProviderNotice | null | undefined>,
  ) => {
    const transport = untrack(client);
    if (!transport || !untrack(provider)) return;
    try {
      toastProviderNotice(host.toast, await send(transport));
      await persist();
    } catch (error) {
      console.warn(`[AgentControls] ${request} failed`, error);
      host.toast.error(error);
    }
  };

  const modelState = computed((): ModelState | null => {
    const running = agent();
    if (!running) return null;
    const found = entry();
    return {
      provider: running.provider,
      modelId: choice().modelId ?? "",
      providers: providers(),
      loading: catalog.loading() || found?.status === "loading",
      serverId: model.serverId,
      choose: (id) =>
        void change(
          "setAgentModel",
          () => saveNative({ model: id }),
          async (transport) => {
            await transport.setAgentModel(agentId, id);
            return undefined;
          },
        ),
      opened: () => catalog.refetchIfStale(untrack(provider)),
      retry: (which) => void catalog.refresh([which]),
      retrying: catalog.refreshing(),
    };
  });
  const effortState = (): EffortState => ({
    options: choice().efforts,
    selected: choice().effortId ?? undefined,
    choose: (id) =>
      void change(
        "setAgentThinkingOption",
        () => saveNative({ thinkingOptionId: id, thinkingModel: untrack(choice).modelId ?? null }),
        (transport) => transport.setAgentThinkingOption(agentId, id),
      ),
  });
  const setOption = (key: string, value: unknown) => {
    const patch = { [key]: value };
    return change(
      "setAgentOptions",
      () => saveOption(key, value),
      async (transport) => {
        await transport.setAgentOptions(agentId, patch);
        return undefined;
      },
    );
  };
  const options = computed(
    (): FeatureControls => ({
      controls: agent()?.controls ?? [],
      options: agent()?.options ?? {},
      setOption,
    }),
  );
  const definitions = computed(() => {
    const id = provider();
    const definition = id ? presentProvider(id, catalog.entries()) : undefined;
    return definition ? [definition] : [];
  });
  const mode = computed((): ModeChoice | null => {
    const running = agent();
    if (!running?.availableModes.length) return null;
    return {
      provider: running.provider,
      definitions: definitions(),
      modes: running.availableModes,
      selected: running.currentModeId,
      disabled: client() === null,
      choose: (id) =>
        void change(
          "setAgentMode",
          () => saveNative({ modeId: id }),
          (transport) => transport.setAgentMode(agentId, id),
        ),
    };
  });

  return (
    <Show when={modelState}>
      {(state) => (
        <ControlsPanel
          model={state}
          effort={effortState}
          options={options}
          mode={mode}
          disabled={() => client() === null}
          compactComposer={props.compactComposer}
          canSwitchProvider={false}
          host={host}
        />
      )}
    </Show>
  );
}

/** A new agent's draft's controls. */
export function DraftAgentControls(props: {
  draft: Accessor<DraftControls>;
  host: ControlsHost;
}): Child {
  const { draft } = props;
  const canSaveNative = computed(() => draft().supportsNativeSettings !== false);
  const saveNative = choiceSaver(() => draft().provider, canSaveNative);
  const saveOption = optionSaver(() => draft().provider, canSaveNative);
  const chosen = (key: "model" | "modeId" | "thinkingOptionId") => {
    const made = draft().chosen;
    return made ? !made[key] : undefined;
  };

  const model = (): ModelState => {
    const current = draft();
    return {
      provider: current.provider ?? "",
      modelId: current.model,
      providers: current.providers,
      loading: current.providersLoading,
      serverId: current.serverId,
      isDefault: chosen("model"),
      choose(id) {
        untrack(draft).chooseModel(id);
        saveNative({ model: id });
      },
      chooseWithProvider(provider, id) {
        const now = untrack(draft);
        if (now.chooseProviderModel(provider, id) && provider === now.provider)
          saveNative({ model: id });
      },
      opened: () => untrack(draft).modelsOpened?.(),
      retry: (provider) => untrack(draft).refreshProvider?.(provider),
      retrying: current.refreshingProvider ?? false,
    };
  };
  const effort = (): EffortState => {
    const current = draft();
    return {
      options: current.efforts,
      selected: current.effort || current.efforts[0]?.id,
      isDefault: chosen("thinkingOptionId"),
      choose(id) {
        const now = untrack(draft);
        now.chooseEffort(id);
        saveNative({ thinkingOptionId: id, thinkingModel: now.model || null });
      },
    };
  };
  const mode = computed((): ModeChoice | null => {
    const current = draft();
    if (!current.provider || !current.modes.length) return null;
    return {
      provider: current.provider,
      definitions: current.providerDefinitions,
      modes: current.modes,
      selected: current.mode,
      choose(id) {
        untrack(draft).chooseMode(id);
        saveNative({ modeId: id });
      },
      disabled: current.disabled,
      isDefault: current.chosen ? !current.chosen.modeId : false,
    };
  });
  const options = computed((): FeatureControls | undefined => {
    const current = draft().optionControls;
    if (!current) return undefined;
    return {
      ...current,
      async setOption(key, value) {
        current.setOption(key, value);
        await saveOption(key, value);
        if (isSpeedOverrideReset(key, value)) await current.refresh?.();
      },
    };
  });

  return (
    <ControlsPanel
      model={computed(model)}
      effort={computed(effort)}
      options={options}
      mode={mode}
      disabled={() => draft().disabled ?? false}
      compactComposer={() => draft().compactLayout}
      canSwitchProvider
      host={props.host}
    />
  );
}
