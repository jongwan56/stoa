import type { IdentityView } from "../api";
import type { Pane, Tab, Workspace } from "../generated/v3-server-message.schema";
import { shownTitle } from "../identity-title";
import { paneIconKey, paneKindLabel } from "../pane-kind";
import { paneIdsInLayout } from "../pane-layout";
import { workspaceFallbackTitle } from "../workspace-creation";
import type { SearchEntry, SearchField } from "./text-search";

/** A Workspace, Tab or Pane that is open, as the sidebar search lists it. */
export interface OpenItem {
  key: string;
  kind: "workspace" | "tab" | "pane";
  workspaceId: string;
  tabId?: string;
  /** The Pane itself, or the only Pane of a Tab. */
  paneId?: string;
  /** The Pane's `kind:provider` mark; a split Tab has `panes` instead and a Workspace neither. */
  icon?: string;
  panes?: number;
}

/** What the open Workspaces, Tabs and Panes are known by, from the stores a view reads. */
export interface OpenSources {
  workspaces: readonly Workspace[];
  tabs: Readonly<Record<string, Tab>>;
  identities: Readonly<Record<string, IdentityView>>;
  labels: ReadonlyMap<string, string>;
  /** The title a Pane or a Tab shows before an identity names it. */
  paneFallback: (pane: Pane) => string;
  tabTitle: (tab: Tab) => string;
  /** Each Terminal Pane's working directory and foreground command. */
  directories: Readonly<Record<string, string>>;
  commands: Readonly<Record<string, string>>;
  /** Stretches of each Agent Pane's conversation that its Host found the query's words in. */
  conversations: ReadonlyMap<string, readonly string[]>;
}

/** The title an identity shows, as the identity store resolves it. */
const titleOf = (identity: IdentityView | undefined, fallback: string) =>
  shownTitle(identity) || fallback;

/** The fields of one named thing: its shown title, the other names it has and its description. */
function named(
  shown: string,
  identity: IdentityView | undefined,
  others: readonly (string | null | undefined)[],
): { aliases: string[]; summaries: string[] } {
  const aliases = new Set<string>();
  for (const name of [identity?.manualTitle, identity?.nativeTitle, identity?.title, ...others]) {
    const text = name?.trim();
    if (text && text !== shown) aliases.add(text);
  }
  const description = identity?.description?.trim();
  return { aliases: [...aliases], summaries: description ? [description] : [] };
}

/** What a Pane holds besides its names: its kind and agent, and the paths it works on. */
function paneDetails(pane: Pane, sources: OpenSources): string[] {
  const { content } = pane;
  const details = [paneKindLabel(pane, sources.labels)];
  if (content.type === "terminal") {
    details.push(sources.directories[pane.id] ?? "", sources.commands[pane.id] ?? "");
  } else if (content.type === "git") {
    details.push(content.path);
  } else if (content.type === "work") {
    const target = content.target as { path?: string };
    details.push(content.cwd, target.path ?? "");
  }
  return [...new Set(details.filter(Boolean))];
}

function fields(
  title: string,
  place: string | null,
  parts: readonly { aliases: string[]; summaries: string[] }[],
  details: readonly string[],
  conversation: readonly string[] = [],
): SearchField[] {
  const text = (role: SearchField["role"]) => (value: string) => ({ role, text: value });
  return [
    { role: "title", text: title },
    ...(place ? [{ role: "place" as const, text: place }] : []),
    ...parts
      .flatMap((part) => part.aliases)
      .filter((alias) => alias !== title)
      .map(text("alias")),
    ...parts.flatMap((part) => part.summaries).map(text("summary")),
    ...details.filter((detail) => detail !== title).map(text("detail")),
    ...conversation.map(text("content")),
  ];
}

/**
 * The open Workspaces, Tabs and Panes as search entries, in sidebar order: a Workspace, then each
 * of its Tabs, and under a split Tab its Panes. A Tab with one Pane is one entry that also answers
 * to what its Pane is known by, as the sidebar draws the two as one row.
 */
export function openEntries(sources: OpenSources): SearchEntry<OpenItem>[] {
  const entries: SearchEntry<OpenItem>[] = [];
  for (const workspace of sources.workspaces) {
    const workspaceIdentity = sources.identities[workspace.id];
    const workspaceTitle = titleOf(workspaceIdentity, workspaceFallbackTitle(workspace.name));
    entries.push({
      item: { key: workspace.id, kind: "workspace", workspaceId: workspace.id },
      fields: fields(
        workspaceTitle,
        null,
        [named(workspaceTitle, workspaceIdentity, [workspace.name])],
        [],
      ),
    });
    for (const tabId of workspace.tabIds) {
      const tab = sources.tabs[tabId];
      if (!tab) continue;
      const ordered = paneIdsInLayout(tab.layout).filter((id) => tab.panes[id]);
      const paneIds = [...ordered, ...Object.keys(tab.panes).filter((id) => !ordered.includes(id))];
      const panes = paneIds.flatMap((id) => tab.panes[id] ?? []);
      const tabTitle = sources.tabTitle(tab);
      const tabNames = named(tabTitle, sources.identities[tab.id], []);
      const paneNames = (pane: Pane) => {
        const identity = sources.identities[pane.id];
        const fallback = sources.paneFallback(pane);
        const title = titleOf(identity, fallback);
        return { shown: title, names: named(title, identity, [fallback]) };
      };
      const [only] = panes;
      if (panes.length === 1 && only) {
        const { shown, names } = paneNames(only);
        entries.push({
          item: {
            key: tab.id,
            kind: "tab",
            workspaceId: workspace.id,
            tabId: tab.id,
            paneId: only.id,
            icon: paneIconKey(only),
          },
          fields: fields(
            tabTitle,
            workspaceTitle,
            [tabNames, { aliases: [shown, ...names.aliases], summaries: names.summaries }],
            paneDetails(only, sources),
            sources.conversations.get(only.id),
          ),
        });
        continue;
      }
      entries.push({
        item: {
          key: tab.id,
          kind: "tab",
          workspaceId: workspace.id,
          tabId: tab.id,
          panes: panes.length,
        },
        fields: fields(tabTitle, workspaceTitle, [tabNames], []),
      });
      for (const pane of panes) {
        const { shown, names } = paneNames(pane);
        entries.push({
          item: {
            key: pane.id,
            kind: "pane",
            workspaceId: workspace.id,
            tabId: tab.id,
            paneId: pane.id,
            icon: paneIconKey(pane),
          },
          fields: fields(
            shown,
            `${workspaceTitle} › ${tabTitle}`,
            [names],
            paneDetails(pane, sources),
            sources.conversations.get(pane.id),
          ),
        });
      }
    }
  }
  return entries;
}
