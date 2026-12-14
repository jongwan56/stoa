import { contextAttachmentScopes, draftContextScope } from "@stoa/agent-core/context-attachments";
import type { PaneTarget } from "@stoa/agent-core/pane-target";
import { getServices } from "@stoa/agent-core/services";
import { text } from "./i18n/text";

/**
 * Opens what a Pane on the Host `serverId` points at, where Stoa shows it: an agent focuses the
 * Pane Stoa shows for it (a subagent's, its parent's), a draft opens as a new Pane with the
 * attachments its Composer holds, and a file in a file Pane. Failures to open an agent or a draft
 * are reported in the Pane; a target Stoa has no place for throws.
 */
export function openPaneTarget({
  serverId,
  target,
  placement,
}: {
  serverId: string;
  target?: PaneTarget;
  placement?: "workspace";
}): void {
  const services = getServices(serverId);
  const report = (cause: unknown) => services.notify(cause);
  switch (target?.kind) {
    case "agent":
      void services.openAgent(target.agentId).catch(report);
      return;
    case "provider_subagent":
      void services.openSubagent(target.subagentId).catch(report);
      return;
    case "draft": {
      if (!services.openScreen) throw new Error("Pane navigation unavailable");
      const scope = draftContextScope(target.draftId);
      const attachments = [...(contextAttachmentScopes.peek()[scope] ?? [])];
      void services.openScreen({ ...target, placement, attachments }).catch(report);
      return;
    }
    case "file":
      services.openFile(target.path, target);
      return;
    default:
      throw new Error(
        text("common.errors.unsupportedNavigation", { kind: target?.kind ?? "unknown" }),
      );
  }
}

/** Opens a Host folder in the file explorer of the Host `serverId`. */
export function openPaneDirectory(serverId: string, path: string) {
  getServices(serverId).openFile(path, { directory: true });
}

/** Opens a Host file's source in a file Pane, even one Stoa would show as a page, such as HTML. */
export function openPaneSource(serverId: string, path: string) {
  const services = getServices(serverId);
  if (!services.openScreen) throw new Error("Pane navigation unavailable");
  void services
    .openScreen({ kind: "file", path, view: "source" })
    .catch((cause: unknown) => services.notify(cause));
}

/** Opens the Git Pane of the Host `serverId`, or says it cannot be opened here. */
export function openPaneChanges(serverId: string) {
  const services = getServices(serverId);
  if (services.openChanges) services.openChanges();
  else services.notify(text("common.errors.gitPaneUnavailable"));
}
