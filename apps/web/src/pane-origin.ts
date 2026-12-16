import { text } from "@/i18n/text";
import type { HostJobSummary } from "./api";
import type { Pane, PaneOrigin } from "./generated/v3-server-message.schema";
import type { Projection } from "./model";
import { paneFallback } from "./pane-titles";

export type PaneOriginKind = PaneOrigin["type"];

export interface ResolvedPaneOrigin {
  kind: PaneOriginKind;
  /** Accessible description and tooltip naming the automation, parent agent or Assistant. */
  label: string;
  /** Compact label shown beside the origin icon in two-line In progress rows. */
  caption: string;
}

/** The recorded provenance of a Root Agent Pane, if opened by a job, agent or Assistant. */
export function paneOrigin(pane: Pane): PaneOrigin | null {
  return pane.content.type === "rootAgent" ? (pane.content.origin ?? null) : null;
}

function findPane(projection: Projection | undefined, paneId: string): Pane | undefined {
  if (!projection) return undefined;
  for (const tab of Object.values(projection.tabs)) {
    const found = tab.panes[paneId];
    if (found) return found;
  }
  return undefined;
}

export function resolvePaneOrigin(
  pane: Pane,
  options: {
    projection?: Projection;
    jobs?: readonly HostJobSummary[];
    titleFor: (id: string, fallback: string) => string;
    labels: ReadonlyMap<string, string>;
  },
): ResolvedPaneOrigin | null {
  const origin = paneOrigin(pane);
  if (!origin) return null;
  switch (origin.type) {
    case "job": {
      const liveName = options.jobs?.find((job) => job.id === origin.jobId)?.name?.trim();
      const name = liveName || origin.jobName?.trim() || null;
      return {
        kind: "job",
        label: name
          ? text("workspaces.tree.origin.jobNamed", { name })
          : text("workspaces.tree.origin.job"),
        caption: name ?? text("workspaces.tree.origin.jobShort"),
      };
    }
    case "agent": {
      const parent = findPane(options.projection, origin.paneId);
      const resolved = parent
        ? options.titleFor(origin.paneId, paneFallback(parent, options.labels)).trim()
        : options.titleFor(origin.paneId, "").trim();
      const name = resolved || null;
      return {
        kind: "agent",
        label: name
          ? text("workspaces.tree.origin.agentNamed", { name })
          : text("workspaces.tree.origin.agent"),
        caption: name ?? text("workspaces.tree.origin.agentShort"),
      };
    }
    case "assistant":
      return {
        kind: "assistant",
        label: text("workspaces.tree.origin.assistant"),
        caption: text("workspaces.tree.origin.assistantShort"),
      };
  }
}
