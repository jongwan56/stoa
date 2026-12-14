import { commandCatalogsOf } from "@stoa/agent-core/command-catalog-cache";
import { replaceProviderSnapshotIcons } from "@stoa/agent-core/data/provider-icons";
import { text } from "@stoa/agent-core/i18n/text";
import { normalizeWorkspacePath } from "@stoa/agent-core/utils/workspace-identity";
import type { AgentProvider } from "@stoa/agent-protocol/agent-types";
import { type Accessor, computed, effect, untrack } from "@stoa/view/reactive";
import type { StoaDaemonClient } from "./client";
import type { PaneModel } from "./pane-model";
import { paneResources } from "./pane-resources";
import { action, type ResourceOptions, resource } from "./resource";

type Snapshot = Awaited<ReturnType<StoaDaemonClient["getProvidersSnapshot"]>>;

/**
 * A Host answers each catalog request with its current provider models and modes, so a catalog
 * stays current until something marks it aged. One nobody reads goes after five minutes.
 */
export function providerCatalog(
  pane: string,
  cwd: string | null,
  client: () => Pick<StoaDaemonClient, "getProvidersSnapshot">,
): ResourceOptions<Snapshot> {
  return {
    key: ["providersSnapshot", pane, cwd],
    freshFor: Infinity,
    load(signal) {
      signal.throwIfAborted();
      return client().getProvidersSnapshot(cwd ? { cwd } : undefined);
    },
  };
}

/** Asks `client`'s Host to look for providers again, then reloads what that changed. */
async function lookAgain(
  client: StoaDaemonClient,
  pane: string,
  directory: string | null,
  catalog: ResourceOptions<Snapshot>,
  providers?: AgentProvider[],
) {
  await client.refreshProvidersSnapshot({ ...(directory ? { cwd: directory } : {}), providers });
  await paneResources.fetch(catalog, { fresh: true });
  // What the Host found changes its commands and other checkouts' catalogs too.
  void paneResources.invalidate(commandCatalogsOf(pane));
  if (!directory)
    void paneResources.invalidate(["providersSnapshot", pane], (key) => key[2] !== null);
}

/**
 * The Pane's provider catalog for `cwd`, read by a view while it is set up and held until its
 * scope goes. It loads while `active`, connected, and the Host offers catalogs.
 */
export function readProviderCatalog(options: {
  model: PaneModel;
  cwd: Accessor<string | null | undefined>;
  active: Accessor<boolean>;
}) {
  const { model } = options;
  const pane = model.serverId;
  const directory = computed(() => normalizeWorkspacePath(options.cwd()));
  const catalog = computed(() =>
    providerCatalog(pane, directory(), () => {
      const client = untrack(model.client);
      if (!client) throw new Error(text("providerSelection.hostDisconnected"));
      return client;
    }),
  );
  const snapshot = resource<Snapshot>(paneResources, () => ({
    ...catalog(),
    enabled: Boolean(
      pane && options.active() && model.client() && model.features()?.providersSnapshot === true,
    ),
  }));
  const entries = () => snapshot.data()?.entries;
  effect(() => {
    const found = entries();
    if (found) untrack(() => replaceProviderSnapshotIcons(pane, found));
  });
  const refresh = action(async (providers?: AgentProvider[]) => {
    const client = untrack(model.client);
    if (client) await lookAgain(client, pane, untrack(directory), untrack(catalog), providers);
  });
  return {
    entries,
    loading: () => snapshot.status() === "pending" && snapshot.loading(),
    refreshing: () => refresh.state().status === "pending",
    refresh,
    /** Loads again a catalog gone stale, or one without `provider` ready. */
    refetchIfStale(provider?: AgentProvider | null) {
      const key = untrack(catalog).key;
      const entry = untrack(entries)?.find((candidate) => candidate.provider === provider);
      if (provider && (!entry || entry.status === "loading")) void paneResources.reload(key);
      else paneResources.refreshStale(key);
    },
  };
}
