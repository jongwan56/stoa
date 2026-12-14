import { text } from "@/i18n/text";
import type { Pane } from "./generated/v3-server-message.schema";
import { isHtmlBrowserTarget } from "./html-file-target";

export type PaneKind = "terminal" | "git" | "agent" | "subagent" | "browser" | "work";
export type PaneIconKind = Exclude<PaneKind, "work"> | "file" | "files" | "fork";

export const paneKindNames = {
  agent: text("panes.kind.agent"),
  subagent: text("panes.kind.subagent"),
  terminal: text("panes.kind.terminal"),
  git: "Git",
  browser: text("panes.kind.browser"),
  file: "File",
  files: "Files",
  fork: "Fork",
} satisfies Record<PaneIconKind, string>;

/** Displays the generated kind names that the Daemon and Web store with a Tab. */
export function tabFallbackTitle(name: string) {
  if (name === "Terminal") return paneKindNames.terminal;
  if (name === "Agent") return paneKindNames.agent;
  if (name === "Subagent") return paneKindNames.subagent;
  return name;
}

export function paneKind(pane: Pane): PaneKind {
  switch (pane.content.type) {
    case "rootAgent":
      return "agent";
    case "subagentProjection":
      return "subagent";
    case "work":
      return isHtmlBrowserTarget(pane.content.target) ? "browser" : "work";
    default:
      return pane.content.type;
  }
}

export function agentProvider(pane: Pane) {
  return pane.content.type === "rootAgent" || pane.content.type === "subagentProjection"
    ? pane.content.provider
    : newAgentDraftProvider(pane);
}

/** The provider of a draft opened from the new-Pane menu, whose first send starts its agent. */
export function newAgentDraftProvider(pane: Pane) {
  if (pane.content.type !== "work") return "";
  const target = pane.content.target as { kind?: string; newAgent?: boolean };
  return target.kind === "draft" && target.newAgent ? pane.content.provider : "";
}

/** Work Panes use the mark of their target, including the provider for a new Agent draft. */
export function paneIconKind(pane: Pane): PaneIconKind {
  if (pane.content.type === "work") {
    if (isHtmlBrowserTarget(pane.content.target)) return "browser";
    const target = pane.content.target as { kind?: string };
    if (target.kind === "file") return "file";
    if (target.kind === "draft") return newAgentDraftProvider(pane) ? "agent" : "fork";
    return "files";
  }
  return paneKind(pane) as Exclude<PaneKind, "work">;
}

/** The mark's identity, stable across updates to the Pane's other fields. */
export function paneIconKey(pane: Pane): string {
  return `${paneIconKind(pane)}:${agentProvider(pane)}`;
}

/** A `kind:provider` key's parts. */
export function splitIconKey(key: string): [PaneIconKind, string] {
  const at = key.indexOf(":");
  return at < 0 ? [key as PaneIconKind, ""] : [key.slice(0, at) as PaneIconKind, key.slice(at + 1)];
}

/** The name the Hosts give an agent, or its Host provider ID. */
export function agentProviderLabel(provider: string, labels: ReadonlyMap<string, string>) {
  return labels.get(provider) ?? provider;
}

/** The name a Pane shows until the user or AI identity gives it a title. */
export function paneKindLabel(pane: Pane, labels: ReadonlyMap<string, string>) {
  switch (pane.content.type) {
    case "git":
      return paneKindNames.git;
    case "terminal":
      return paneKindNames.terminal;
    case "subagentProjection":
      return paneKindNames.subagent;
    case "work": {
      const target = pane.content.target as { kind?: string; path?: string };
      return target.kind === "file"
        ? target.path?.split(/[\\/]/).pop() || paneKindNames.file
        : target.kind === "draft"
          ? newAgentDraftProvider(pane)
            ? agentProviderLabel(pane.content.provider, labels)
            : paneKindNames.fork
          : paneKindNames.files;
    }
    case "browser":
      return paneKindNames.browser;
    case "rootAgent":
      return agentProviderLabel(pane.content.provider, labels) || paneKindNames.agent;
  }
}
