/**
 * A new agent's choices while its draft is open: the provider, model, mode and effort, read against
 * the Pane Host's provider catalog for the draft's directory, and the provider options the Host
 * lists for that selection. The draft's Composer draws `agentControls` and sends what the rest says.
 * `draftChoices` is the provider, model, mode and effort part against any catalog, such as the one
 * the Host gives Stoa's Assistant.
 */
import type { DraftControls } from "@stoa/agent-core/composer/agent-controls/types";
import { text } from "@stoa/agent-core/i18n/text";
import { filterSelectableModels } from "@stoa/agent-core/provider-selection/model-catalog";
import type {
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
  ProviderOptions,
  ProviderSnapshotEntry,
} from "@stoa/agent-protocol/agent-types";
import { type Accessor, computed, effect, untrack } from "@stoa/view/reactive";
import {
  chosenDraftOptions,
  controlsRequest,
  createDraftOptions,
  type HostOptionsAnswer,
  shownDraftOptions,
} from "./draft-options";
import {
  ANSWERING_STATUSES,
  type ModelsByProvider,
  type OpenedAgentSettings,
  openAgentForm,
  PICKABLE_STATUSES,
  providerDefinitionsById,
  resolveEffectiveModel,
} from "./draft-provider";
import type { DraftForCommands } from "./native-command-catalog";
import type { PaneModel } from "./pane-model";
import { paneResources } from "./pane-resources";
import { readProviderCatalog } from "./provider-catalog";
import {
  type DraftChoices,
  draftCommandTarget,
  draftEffortId,
  draftModeId,
  draftModelId,
  providerChoices,
} from "./provider-picker";
import { presentProviders } from "./provider-presentation";
import { resource } from "./resource";

/** Which of mode, model and effort the person set, or the draft opened with. */
export type ChosenAgentSettings = { modeId: boolean; model: boolean; thinkingOptionId: boolean };

export interface DraftSetup {
  selectedProvider: AgentProvider | null;
  providerDefinitions: ReturnType<typeof presentProviders>;
  /** The Host is still settling the providers' models and defaults. */
  isModelLoading: boolean;
  chosen: ChosenAgentSettings;
  workingDir: string;
  effectiveModeId: string;
  effectiveModelId: string;
  effectiveThinkingOptionId: string;
  providerOptions: ProviderOptions | undefined;
  agentControls: DraftControls;
  commandDraft: DraftForCommands;
}

const noModels: AgentModelDefinition[] = [];
const noModes: AgentMode[] = [];
const noEfforts: NonNullable<AgentModelDefinition["thinkingOptions"]> = [];

/** The catalog's providers as the draft's fields and pickers read them. */
function catalogOf(entries: ProviderSnapshotEntry[] | undefined) {
  const definitions = presentProviders(entries);
  const ready: ModelsByProvider = new Map();
  const models = new Map<AgentProvider, AgentModelDefinition[]>();
  // The first row a provider advertises is the one shown.
  const rows = new Map<AgentProvider, ProviderSnapshotEntry>();
  for (const row of entries ?? []) {
    const selectable = filterSelectableModels(row.models ?? null);
    models.set(row.provider, selectable ?? noModels);
    ready.set(row.provider, row.status === "ready" ? selectable : null);
    if (!rows.has(row.provider)) rows.set(row.provider, row);
  }
  return {
    entries,
    definitions,
    byName: providerDefinitionsById(definitions),
    answering: providerDefinitionsById(definitions, entries, ANSWERING_STATUSES),
    ready,
    rows,
    pickable: {
      selectableProviders: providerDefinitionsById(definitions, entries, PICKABLE_STATUSES),
      models,
    },
  };
}

/** A Host's providers as a draft's choices read them, and how to ask for them again. */
export interface ProviderCatalogSource {
  entries: Accessor<ProviderSnapshotEntry[] | undefined>;
  loading: Accessor<boolean>;
  refreshing: Accessor<boolean>;
  /** Asks the Host to look for `providers` (or every provider) again. */
  refresh(providers?: AgentProvider[]): void;
  /** Loads again a catalog gone stale, or one without `provider` ready. */
  refetchIfStale(provider?: AgentProvider | null): void;
}

/**
 * The provider, model, mode and effort picked against `catalog`, settled as an Agent Pane's draft
 * settles them: until the person picks, each follows `initialValues`, else the provider's default.
 * New `initialValues` start the fields over.
 */
export function draftChoices(options: {
  serverId: string;
  catalog: ProviderCatalogSource;
  connected: Accessor<boolean>;
  initialValues: Accessor<OpenedAgentSettings | undefined>;
}) {
  const { serverId, catalog: source } = options;
  const catalog = computed(() => catalogOf(source.entries()));

  const form = openAgentForm(() => untrack(catalog).pickable);
  effect(() => {
    const read = catalog();
    const initialValues = options.initialValues();
    untrack(() =>
      form.refresh({
        serverId,
        visible: true,
        hasSnapshot: read.entries !== undefined,
        initialValues,
        providerModels: read.ready,
        providers: read.answering,
      }),
    );
  });

  const fields = computed(() => {
    const { form: chosen, pending } = form.state();
    const read = catalog();
    const row = chosen.provider === null ? undefined : read.rows.get(chosen.provider);
    const offeredModels =
      chosen.provider === null
        ? noModels
        : (filterSelectableModels(row?.models ?? null) ?? noModels);
    const advertised =
      chosen.provider === null ? undefined : read.byName.get(chosen.provider)?.modes;
    const loading =
      options.connected() && (pending || source.loading() || row?.status === "loading");
    const modes: AgentMode[] = row?.modes ?? advertised ?? noModes;
    const choices: DraftChoices = {
      provider: chosen.provider,
      model: chosen.model,
      mode: chosen.modeId,
      effort: chosen.thinkingOptionId,
      offeredModels,
      offeredModes: modes,
    };
    const modelId = draftModelId(choices);
    return {
      choices,
      modes,
      loading,
      modeId: draftModeId(choices, loading),
      modelId,
      effortId: draftEffortId(choices, modelId),
      efforts: resolveEffectiveModel(offeredModels, modelId)?.thinkingOptions ?? noEfforts,
    };
  });

  const chosen = computed((): ChosenAgentSettings => {
    const { userModified } = form.state();
    const initialValues = options.initialValues();
    return {
      modeId: userModified.modeId || Boolean(initialValues?.modeId),
      model: userModified.model || Boolean(initialValues?.model),
      thinkingOptionId: userModified.thinkingOptionId || Boolean(initialValues?.thinkingOptionId),
    };
  });

  /** The controls for what is picked, without provider options. */
  const controls = computed(
    (): Omit<DraftControls, "optionControls" | "supportsNativeSettings"> => {
      const { choices, modes, loading, efforts, effortId } = fields();
      const read = catalog();
      return {
        serverId,
        provider: choices.provider,
        providers: providerChoices(read.entries, options.connected()),
        providerDefinitions: read.definitions,
        providersLoading: loading,
        model: choices.model,
        modes,
        mode: choices.mode,
        efforts,
        effort: effortId,
        chosen: chosen(),
        chooseModel: (id) => form.setModel(id),
        chooseProviderModel: (next, id) => form.setProviderAndModel(next, id),
        chooseMode: (id) => form.setMode(id),
        chooseEffort: (id) => form.setThinking(id),
        modelsOpened: () => source.refetchIfStale(untrack(fields).choices.provider),
        refreshProvider: (next) => source.refresh(next ? [next] : undefined),
        refreshingProvider: source.refreshing(),
      };
    },
  );

  return { catalog, form, fields, chosen, controls };
}

/**
 * The draft's choices for the Pane `model`, kept current in the calling scope. `directory` is where
 * the agent will work; the catalog and the Host's option controls load while `active`.
 */
export function draftSetup(options: {
  model: PaneModel;
  directory: Accessor<string>;
  initialValues?: OpenedAgentSettings;
  initialProviderOptions?: ProviderOptions;
  active: Accessor<boolean>;
}): Accessor<DraftSetup> {
  const { model, initialValues } = options;
  const serverId = model.serverId;
  const workingDir = computed(() => options.directory().trim());
  const connected = () => model.client() !== null;
  const snapshot = readProviderCatalog({ model, cwd: workingDir, active: options.active });
  const { catalog, form, fields, chosen, controls } = draftChoices({
    serverId,
    catalog: snapshot,
    connected,
    initialValues: () => initialValues,
  });
  const provider = computed(() => fields().choices.provider);

  // The provider options the Host lists for what is selected, and the values the agent gets.
  const optionState = createDraftOptions({
    provider: untrack(provider),
    opened: options.initialProviderOptions,
    currentProvider: () => form.peek().form.provider,
  });
  effect(() => {
    const current = provider();
    untrack(() => optionState.observeProvider(current));
  });
  const request = computed(() => {
    const { choices, modelId, effortId } = fields();
    const config = controlsRequest(optionState.state(), {
      provider: choices.provider,
      cwd: workingDir(),
      modeId: choices.mode,
      modelId,
      thinkingOptionId: effortId,
    });
    const key = ["providerControls", serverId, config];
    return { config, key, id: JSON.stringify(key) };
  });
  // Every screen showing the controls asks again; coming back within five minutes reuses the answer.
  const answer = resource<HostOptionsAnswer>(paneResources, () => {
    const { config, key, id } = request();
    return {
      key,
      freshFor: 5 * 60_000,
      reloadOnRead: true,
      enabled: Boolean(serverId && model.client() && config),
      async load() {
        const client = untrack(model.client);
        if (!client || !config) throw new Error(text("providerSelection.hostDisconnected"));
        const reply = await client.listProviderControls(config);
        if (reply.error) throw new Error(reply.error);
        return {
          provider: config.provider,
          requestKey: id,
          controls: reply.controls ?? [],
          options: reply.options ?? {},
        };
      },
    };
  });
  effect(() => {
    const received = answer.data();
    if (received) untrack(() => optionState.applyAnswer(received));
  });

  return computed(() => {
    const { choices, loading, modeId, modelId, effortId } = fields();
    const state = optionState.state();
    const shown = shownDraftOptions(state, {
      provider: choices.provider,
      requestKey: request().id,
    });
    const providerOptions = chosenDraftOptions(state);
    const read = catalog();
    const row = choices.provider === null ? undefined : read.rows.get(choices.provider);
    const cwd = workingDir();
    return {
      selectedProvider: choices.provider,
      providerDefinitions: read.definitions,
      isModelLoading: loading,
      chosen: chosen(),
      workingDir: cwd,
      effectiveModeId: modeId,
      effectiveModelId: modelId,
      effectiveThinkingOptionId: effortId,
      providerOptions,
      agentControls: {
        ...controls(),
        optionControls: shown
          ? {
              ...shown,
              setOption: optionState.setOption,
              refresh: () => paneResources.invalidate(untrack(request).key),
            }
          : undefined,
        supportsNativeSettings: row?.supportsNativeSettings,
      },
      commandDraft: draftCommandTarget({
        choices,
        cwd,
        modelId,
        effortId,
        providerOptions,
      }),
    };
  });
}
