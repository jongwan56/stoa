import type { AgentMode, ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";

/** A mode with its color tier default filled in. */
type PresentedMode = AgentMode & { colorTier: string };

/** A provider as the Pane's pickers show it, from the Host's provider list. */
export interface ProviderPresentation {
  id: string;
  label: string;
  description: string;
  /** The mode a new agent starts in, when the provider names one. */
  defaultModeId: string | null;
  modes: PresentedMode[];
}

function presentMode({ colorTier = "moderate", ...mode }: AgentMode) {
  return { ...mode, colorTier };
}

function present({
  provider,
  label,
  description,
  defaultModeId,
  modes,
}: ProviderSnapshotEntry): ProviderPresentation {
  return {
    id: provider,
    label: label ?? provider,
    description: description ?? "",
    defaultModeId: defaultModeId ?? null,
    modes: (modes ?? []).map(presentMode),
  };
}

const entryOf = (provider: string, entries?: readonly ProviderSnapshotEntry[]) =>
  entries?.find((entry) => entry.provider === provider);

export function presentProviders(
  entries: readonly ProviderSnapshotEntry[] | undefined,
): ProviderPresentation[] {
  return (entries ?? []).map(present);
}

/** The provider's name as the Host gives it, else its id. */
export function providerDisplayName(
  provider: string,
  entries: readonly ProviderSnapshotEntry[] | undefined,
): string {
  return entryOf(provider, entries)?.label ?? provider;
}

/** The provider as shown, when the Host lists it. */
export function presentProvider(
  provider: string,
  entries: readonly ProviderSnapshotEntry[] | undefined,
): ProviderPresentation | undefined {
  const entry = entryOf(provider, entries);
  return entry && present(entry);
}
