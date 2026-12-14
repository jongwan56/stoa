/**
 * The provider, model, mode and effort a new agent's draft is set to. Until the person picks
 * something, each field follows what the draft was opened with, else the provider's defaults.
 */
import { text } from "@stoa/agent-core/i18n/text";
import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import { findModelByReference } from "@stoa/agent-core/provider-selection/model-catalog";
import type {
  AgentModelDefinition,
  AgentProvider,
  ProviderSnapshotEntry,
} from "@stoa/agent-protocol/agent-types";
import { type Accessor, signal } from "@stoa/view/reactive";

/** What a draft was opened with, such as the settings of the agent it was forked from. */
export interface OpenedAgentSettings {
  provider?: AgentProvider;
  modeId?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
}

export interface AgentSettings {
  provider: AgentProvider | null;
  modeId: string;
  model: string;
  thinkingOptionId: string;
}

/** The providers a person can pick and each provider's models. */
export interface PickableProviders {
  selectableProviders: ReadonlyMap<AgentProvider, ProviderPresentation>;
  models: ReadonlyMap<AgentProvider, AgentModelDefinition[]>;
}

type Picked = Record<keyof AgentSettings, boolean>;
type Models = AgentModelDefinition[] | null;
/** Each provider's models, or null while the Host is still loading them. */
export type ModelsByProvider = Map<AgentProvider, Models>;

/** Providers that answer, or will once loaded. */
export const ANSWERING_STATUSES = new Set<ProviderSnapshotEntry["status"]>(["ready", "loading"]);
/** Providers a person can pick now. */
export const PICKABLE_STATUSES = new Set<ProviderSnapshotEntry["status"]>(["ready"]);

/**
 * The definitions by provider id. With `entries` and `statuses`, only providers the Host lists as
 * enabled and in one of `statuses`.
 */
export function providerDefinitionsById(
  definitions: ProviderPresentation[],
  entries?: ProviderSnapshotEntry[],
  statuses?: ReadonlySet<ProviderSnapshotEntry["status"]>,
): Map<AgentProvider, ProviderPresentation> {
  const listed =
    entries?.length && statuses
      ? new Set(
          entries.flatMap((entry) =>
            entry.enabled && statuses.has(entry.status) ? [entry.provider] : [],
          ),
        )
      : undefined;
  const kept = listed ? definitions.filter((definition) => listed.has(definition.id)) : definitions;
  return new Map(kept.map((definition) => [definition.id, definition]));
}

/** The model `id` names, by id or alias. */
export function resolveEffectiveModel(models: Models, id: string): AgentModelDefinition | null {
  if (!id.trim()) return null;
  return findModelByReference(models, id) ?? null;
}

function providerDefaultMode(provider: ProviderPresentation | undefined): string {
  const modes = provider?.modes ?? [];
  const preferred = provider?.defaultModeId;
  const known = !modes.length || modes.some((mode) => mode.id === preferred);
  return preferred && known ? preferred : (modes[0]?.id ?? "");
}

function providerDefaultModel(models: Models): string {
  return models?.find((model) => model.isDefault)?.id ?? "";
}

/** A model the person picked; one the list does not have falls back to the default. */
function pickedModel(models: Models, input: string): string {
  const id = input.trim();
  if (!models) return id;
  return resolveEffectiveModel(models, id)?.id ?? providerDefaultModel(models);
}

/** A model the draft was opened with: listed, the word `default`, or kept as written. */
function openedModel(models: Models, input: string | null | undefined): string {
  const id = input?.trim() ?? "";
  const listed = resolveEffectiveModel(models, id);
  if (listed) return listed.id;
  if (id === "default" && models?.length) return providerDefaultModel(models);
  return id;
}

/** `wanted` if the model offers it, else the model's default effort; "" for a model without. */
function effortFor(models: Models, modelId: string, wanted: string): string {
  const model = resolveEffectiveModel(models, modelId);
  const efforts = model?.thinkingOptions ?? [];
  if (!model || !efforts.length) return "";
  const id = wanted.trim();
  if (efforts.some((effort) => effort.id === id)) return id;
  return model.defaultThinkingOptionId ?? efforts[0]?.id ?? "";
}

interface FormInputs {
  serverId: string | null;
  visible: boolean;
  hasSnapshot: boolean;
  initialValues: OpenedAgentSettings | undefined;
  providerModels: ModelsByProvider;
  providers: ReadonlyMap<AgentProvider, ProviderPresentation>;
}

interface Form {
  form: AgentSettings;
  /** Fields the person set; the others follow the opened values and defaults. */
  userModified: Picked;
  /** Whether the fields still wait for the Host's providers to settle. */
  pending: boolean;
}

const blank: AgentSettings = { provider: null, modeId: "", model: "", thinkingOptionId: "" };
const nothingPicked: Picked = {
  provider: false,
  modeId: false,
  model: false,
  thinkingOptionId: false,
};

/** Settles the fields the person has not picked from what the draft opened with. */
function settle(state: Form, inputs: FormInputs): Form {
  const seed = inputs.initialValues ?? {};
  const { form, userModified: picked } = state;
  const provider = picked.provider ? form.provider : (seed.provider ?? form.provider);
  const models = provider ? (inputs.providerModels.get(provider) ?? null) : null;
  // Without a provider only what the person picked stays.
  const model = picked.model ? form.model : provider ? openedModel(models, seed.model) : "";
  const modeId = picked.modeId
    ? form.modeId
    : provider
      ? seed.modeId?.trim() || providerDefaultMode(inputs.providers.get(provider))
      : "";
  const wanted = picked.thinkingOptionId
    ? form.thinkingOptionId
    : (seed.thinkingOptionId?.trim() ?? "");
  const thinkingOptionId = !provider ? "" : models ? effortFor(models, model, wanted) : wanted;
  return { ...state, pending: false, form: { provider, model, modeId, thinkingOptionId } };
}

/** The fields of one draft. `catalog` gives the current providers and models when one is picked. */
export function openAgentForm(catalog: () => PickableProviders) {
  const state = signal<Form>({ form: blank, userModified: nothingPicked, pending: true });
  let opened: string | undefined;

  function pick(form: Partial<AgentSettings>, fields: Partial<Picked>) {
    const current = state.peek();
    state.set({
      ...current,
      form: { ...current.form, ...form },
      userModified: { ...current.userModified, ...fields },
    });
  }

  /** A new model and the effort to go with it: the same model keeps its effort. */
  function withModel(models: Models, id: string, sameProvider: boolean) {
    const { form } = state.peek();
    const model = pickedModel(models, id);
    const before = models
      ? (resolveEffectiveModel(models, form.model)?.id ?? "")
      : form.model.trim();
    const keep = sameProvider && before === model;
    return { model, thinkingOptionId: effortFor(models, model, keep ? form.thinkingOptionId : "") };
  }

  return {
    state: state as Accessor<Form>,
    peek: () => state.peek(),
    /** Takes the draft's current inputs; new opening values or visibility start the fields over. */
    refresh(inputs: FormInputs) {
      const seed = inputs.initialValues ?? {};
      const key = JSON.stringify([
        inputs.serverId,
        inputs.visible,
        seed.provider,
        seed.model,
        seed.modeId,
        seed.thinkingOptionId,
      ]);
      let next = state.peek();
      if (key !== opened) next = { ...next, userModified: nothingPicked, pending: true };
      opened = key;
      const ready = inputs.visible && inputs.serverId && inputs.hasSnapshot;
      state.set(ready && next.pending ? settle(next, inputs) : next);
    },
    setProviderAndModel(provider: AgentProvider, id: string): boolean {
      const { selectableProviders, models } = catalog();
      const definition = selectableProviders.get(provider);
      if (!definition) return false;
      const { form } = state.peek();
      const same = form.provider === provider;
      const keptMode = same ? form.modeId.trim() : "";
      pick(
        {
          ...withModel(models.get(provider) ?? null, id, same),
          provider,
          modeId: keptMode || providerDefaultMode(definition),
        },
        { provider: true, model: true },
      );
      return true;
    },
    setModel(id: string) {
      const { provider } = state.peek().form;
      const listed = provider ? catalog().models.get(provider) : undefined;
      pick(withModel(listed?.length ? listed : null, id, true), { model: true });
    },
    setMode: (modeId: string) => pick({ modeId }, { modeId: true }),
    setThinking: (thinkingOptionId: string) =>
      pick({ thinkingOptionId }, { thinkingOptionId: true }),
  };
}

/** Why the draft cannot be sent yet, or null when it can. */
export function draftSubmissionError(input: {
  connected: boolean;
  cwd: string | null;
  availableProviders: number;
  provider: AgentProvider | null;
  loading: boolean;
}): string | null {
  if (!input.connected) return text("providerSelection.readiness.hostDisconnected");
  if (!input.availableProviders) return text("providerSelection.readiness.noProviders");
  if (!input.provider) return text("providerSelection.selectModel");
  if (input.loading) return text("providerSelection.readiness.modelDefaultsLoading");
  if (!input.cwd) return text("providerSelection.readiness.workspaceDirectoryNotFound");
  return null;
}

/** A draft works where it was set up to, else in its workspace's directory. */
export function resolveDraftWorkingDirectory(input: {
  workspaceDirectory: string | null;
  initialSetup: { cwd: string } | null;
}): string | null {
  return input.initialSetup?.cwd ?? input.workspaceDirectory;
}
