import type { CommandDraft } from "@stoa/agent-core/command-catalog-cache";
import { text } from "@stoa/agent-core/i18n/text";
import type { DraftForCommands } from "@stoa/agent-core/native-command-catalog";
import { filterSelectableModels } from "@stoa/agent-core/provider-selection/model-catalog";
import type {
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
  ProviderSnapshotEntry,
} from "@stoa/agent-protocol/agent-types";
import { compareRanks, type Rank, rankFields } from "./text-search";

/**
 * What the model pickers list: the Host's enabled providers, each with its models, still loading,
 * or why it has none. A provider that offers no model the user may pick lists one row for its own
 * default.
 */

/** A model in a picker, under the provider that runs it. */
export interface ModelRow {
  /** Unique across providers. */
  key: string;
  provider: string;
  providerLabel: string;
  /** Empty for a provider's own default. */
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export type ProviderModels =
  | { kind: "models"; rows: ModelRow[] }
  | { kind: "loading" }
  /** Why the provider lists no models. */
  | { kind: "error"; message: string };

/** A provider a picker offers. */
export interface ProviderChoice {
  id: string;
  label: string;
  models: ProviderModels;
}

function modelRows(
  provider: string,
  providerLabel: string,
  catalog: AgentModelDefinition[] | undefined,
): ProviderModels {
  if (!catalog) return { kind: "loading" };
  const offered = filterSelectableModels(catalog) ?? [];
  const row = (id: string, label: string, extra: Partial<ModelRow>): ModelRow => ({
    key: `${provider}:${id}`,
    provider,
    providerLabel,
    id,
    label,
    ...extra,
  });
  if (offered.length === 0)
    return {
      kind: "models",
      rows: [row("", text("providerSelection.defaultModel"), { isDefault: true })],
    };
  return {
    kind: "models",
    rows: offered.map((model) =>
      row(model.id, model.label, {
        // A model without a description is described by its id.
        ...{ description: model.description ?? model.id, isDefault: model.isDefault },
      }),
    ),
  };
}

/** A provider still loading reads as unreachable once its Host is disconnected. */
function entryModels(
  entry: ProviderSnapshotEntry,
  label: string,
  connected: boolean,
): ProviderModels {
  if (entry.status === "ready" || entry.models?.length)
    return modelRows(entry.provider, label, entry.models);
  if (entry.status === "loading")
    return connected
      ? { kind: "loading" }
      : { kind: "error", message: text("providerSelection.hostDisconnected") };
  const fallback =
    entry.status === "unavailable"
      ? "providerSelection.unavailable"
      : "providerSelection.unknownError";
  return { kind: "error", message: entry.error ?? text(fallback) };
}

/** The catalog's enabled providers, in its order. */
export function providerChoices(
  entries: readonly ProviderSnapshotEntry[] | undefined,
  connected = true,
): ProviderChoice[] {
  return (entries ?? [])
    .filter(({ enabled }) => enabled)
    .map((entry) => {
      const label = entry.label === undefined ? entry.provider : entry.label;
      return { id: entry.provider, label, models: entryModels(entry, label, connected) };
    });
}

/** Every listed model of `providers`, provider by provider. */
export function allModelRows(providers: readonly ProviderChoice[]): ModelRow[] {
  return providers.flatMap(({ models }) => (models.kind === "models" ? models.rows : []));
}

/**
 * The chosen model's name: its row's label, the id the user typed, or the provider's default;
 * while the provider loads or fails, a word for that.
 */
export function chosenModelLabel({
  providers,
  provider,
  model,
  loading,
}: {
  providers: readonly ProviderChoice[];
  provider: string;
  model: string;
  loading: boolean;
}): string {
  const id = provider.trim();
  const models = id ? providers.find((choice) => choice.id === id)?.models : undefined;
  switch (models?.kind) {
    case "models": {
      const row = models.rows.find((candidate) => candidate.id === model);
      if (row) return row.label;
      return (
        model.trim() ||
        (models.rows.find((candidate) => candidate.isDefault)?.label ??
          text("providerSelection.defaultModel"))
      );
    }
    case "error":
      return text("providerSelection.error");
    case "loading":
      return text("providerSelection.loading");
    default:
      return text(loading ? "providerSelection.loading" : "providerSelection.selectModel");
  }
}

/** A row's description in a list across providers, led by its provider's name. */
export function descriptionWithProvider(row: ModelRow): string {
  const { providerLabel, description } = row;
  return description ? `${providerLabel} · ${description}` : providerLabel;
}

/**
 * The rows matching `query` by name, id, provider or description, best match first and equal
 * matches by name; all rows, as they are, without a query.
 */
export function searchModelRows(rows: readonly ModelRow[], query: string): ModelRow[] {
  if (!query) return [...rows];
  const matches: [ModelRow, Rank][] = [];
  for (const each of rows) {
    const fields = [each.label, each.id, each.providerLabel, each.description ?? ""];
    const score = rankFields(query, fields);
    if (score) matches.push([each, score]);
  }
  matches.sort(
    ([a, first], [b, second]) => compareRanks(first, second) || a.label.localeCompare(b.label),
  );
  return matches.map(([row]) => row);
}

/** What a new agent's draft has chosen so far, and what its provider offers. */
export interface DraftChoices {
  provider: AgentProvider | null;
  model: string;
  mode: string;
  effort: string;
  /** The provider's pickable models. */
  offeredModels: readonly AgentModelDefinition[];
  offeredModes: readonly AgentMode[];
}

/** The model a draft creates with: the chosen one, or the provider's default. */
export function draftModelId({ model, offeredModels }: DraftChoices): string {
  const chosen = model.trim();
  return chosen || (offeredModels.find((candidate) => candidate.isDefault)?.id ?? "");
}

/**
 * The mode a draft creates with: the chosen one while it is offered (or the modes are still
 * loading), else the first offered.
 */
export function draftModeId({ mode, offeredModes }: DraftChoices, modesLoading: boolean): string {
  const chosen = mode.trim();
  if (modesLoading || offeredModes.some(({ id }) => id === chosen)) return chosen;
  return offeredModes[0]?.id ?? "";
}

/** The effort a draft creates with: the chosen one, or `modelId`'s default. */
export function draftEffortId({ effort, offeredModels }: DraftChoices, modelId: string): string {
  const chosen = effort.trim();
  if (chosen) return chosen;
  return offeredModels.find(({ id }) => id === modelId)?.defaultThinkingOptionId ?? "";
}

/** What a draft's commands run against: a project and provider first, then its choices. */
export function draftCommandTarget({
  choices,
  cwd,
  modelId,
  effortId,
  providerOptions,
}: {
  choices: DraftChoices;
  cwd: string;
  modelId: string;
  effortId: string;
  providerOptions?: CommandDraft["providerOptions"];
}): DraftForCommands {
  const directory = cwd.trim();
  if (!directory) return { status: "no-project" };
  if (!choices.provider) return { status: "no-provider" };
  const config: CommandDraft = {
    provider: choices.provider,
    cwd: directory,
  };
  if (choices.offeredModes.length > 0 && choices.mode) config.modeId = choices.mode;
  if (modelId) config.model = modelId;
  if (effortId) config.thinkingOptionId = effortId;
  if (providerOptions) config.providerOptions = providerOptions;
  return { config, status: "ready" };
}
