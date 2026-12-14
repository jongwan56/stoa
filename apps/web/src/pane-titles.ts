import { type Accessor, computed, signal } from "@stoa/view";
import { identityTitles } from "./components/identity";
import type { Pane, Tab } from "./generated/v3-server-message.schema";
import { agentLabels } from "./host-agents";
import { paneKindLabel, paneKindNames, tabFallbackTitle } from "./pane-kind";
import { paneIdsInLayout } from "./pane-layout";

// the Host's own title for each agent Pane, as its mounted original panel last reported it.
const titles = signal<ReadonlyMap<string, string>>(new Map());
// The working directory of each Terminal Pane, as its Daemon last reported it.
const directories = signal<Readonly<Record<string, string>>>({});

export function publishAgentTitle(paneId: string, title: string | null) {
  const next = title?.trim() || null;
  const current = titles.peek();
  if ((current.get(paneId) ?? null) === next) return;
  const updated = new Map(current);
  if (next) updated.set(paneId, next);
  else updated.delete(paneId);
  titles.set(updated);
}

export function publishTerminalDirectories(next: Readonly<Record<string, string>>) {
  directories.set(next);
}

/** The working directory each Terminal Pane last reported, by Pane; reactive. */
export function terminalDirectories(): Readonly<Record<string, string>> {
  return directories();
}

/** The last segment of a reported directory, `~` for home, as a terminal tab names it. */
export function directoryName(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/, "");
  if (!trimmed) return directory.trim() ? "/" : "";
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

/** An Agent's working directory shortened to its last two segments, as the Pane header and the
 * compact title show it. */
export function compactCwd(cwd: string) {
  if (cwd === "/" || /^[A-Za-z]:[\\/]?$/.test(cwd)) return cwd;
  const separator = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const normalized = cwd.replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  if (segments.length <= 2) return normalized;
  return `…${separator}${segments.slice(-2).join(separator)}`;
}

/** The title a Pane shows until Stoa's identity names it: an agent Pane uses the Host's title,
 * provisional from its first message, and a Terminal its working directory, before its kind. */
export function paneFallback(pane: Pane, labels: ReadonlyMap<string, string>): string {
  if (pane.content.type === "rootAgent") {
    const title = titles().get(pane.id);
    if (title) return title;
  }
  if (pane.content.type === "terminal") {
    const directory = directories()[pane.id];
    const name = directory ? directoryName(directory) : "";
    if (name) return name;
  }
  return paneKindLabel(pane, labels);
}

export function paneLabel(pane: Accessor<Pane>): Accessor<string> {
  const labels = agentLabels();
  return computed(() => paneFallback(pane(), labels()));
}

/** A Terminal or Fork Tab takes the title of its first Pane. */
export function tabFallback(
  tab: Tab,
  titleFor: (id: string, fallback: string) => string,
  labels: ReadonlyMap<string, string>,
): string {
  if (tab.name === "Terminal" || tab.name === paneKindNames.fork) {
    const first =
      paneIdsInLayout(tab.layout).find((id) => tab.panes[id]) ?? Object.keys(tab.panes)[0];
    const pane = first ? tab.panes[first] : undefined;
    if (pane) return titleFor(pane.id, paneFallback(pane, labels));
  }
  return tabFallbackTitle(tab.name);
}

export function tabLabel(tab: Accessor<Tab>): Accessor<string> {
  const labels = agentLabels();
  const titleFor = identityTitles();
  return computed(() => tabFallback(tab(), titleFor, labels()));
}

/** A Tab's shown title, for code that names Tabs outside a view: the identity titles and agent
 * names come in rather than from the view's context. */
export function tabTitle(
  tab: Tab,
  titleFor: (id: string, fallback: string) => string,
  labels: ReadonlyMap<string, string>,
): string {
  return titleFor(tab.id, tabFallback(tab, titleFor, labels));
}
