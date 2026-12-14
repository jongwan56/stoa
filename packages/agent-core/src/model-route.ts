import type { ProviderChoice } from "./provider-picker";

/** Where a model list stands: on every provider, or inside one provider's models. */
export type ModelListPage =
  | { kind: "all" }
  | { kind: "provider"; providerId: string; providerLabel: string };

export const EVERY_PROVIDER: ModelListPage = { kind: "all" };

export function insideProvider({ id, label }: Pick<ProviderChoice, "id" | "label">): ModelListPage {
  return { kind: "provider", providerId: id, providerLabel: label };
}

/**
 * The page a model list opens on: the only provider's models, or the chosen model's provider once
 * a model is chosen; otherwise every provider.
 */
export function openingPage(
  providers: readonly ProviderChoice[],
  provider: string,
  model: string,
): ModelListPage {
  if (providers.length === 1) return insideProvider(providers[0] as ProviderChoice);
  const chosen = provider && model ? providers.find(({ id }) => id === provider) : undefined;
  return chosen ? insideProvider(chosen) : EVERY_PROVIDER;
}

/**
 * The page the model sheet's model row opens: a running agent keeps its provider, so it browses
 * only that provider's models (the first listed when it is not among them); a new agent's draft
 * may switch, so it starts from every provider.
 */
export function sheetModelsPage({
  providers,
  provider,
  canSwitchProvider,
}: {
  providers: readonly ProviderChoice[];
  provider: string;
  canSwitchProvider: boolean;
}): ModelListPage {
  if (canSwitchProvider) return EVERY_PROVIDER;
  const own = providers.find(({ id }) => id === provider) ?? providers[0];
  return own ? insideProvider(own) : EVERY_PROVIDER;
}
