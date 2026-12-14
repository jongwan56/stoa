import { text } from "@/i18n/text";
import type { Icon } from "@/ui/icon";
import { Download, FolderOpen, Search, SquareArrowOutUpRight } from "@/ui/icons";
import type { AgentPaneCommand } from "../agent-pane-commands";
import type { Pane } from "../generated/v3-server-message.schema";
import { isHtmlBrowserTarget } from "../html-file-target";

interface PaneTool {
  action: AgentPaneCommand;
  label: string;
  icon: Icon;
  description?: string;
}

/** Tools exposed by Pane chrome. Local file actions only apply on the Pane's own Host. */
export function paneTools(pane: Pane | undefined, fileManager: string | null): PaneTool[] {
  const content = pane?.content;
  if (content?.type === "rootAgent" || content?.type === "subagentProjection")
    return [{ action: "search", label: text("panes.tools.searchConversation"), icon: Search }];
  if (content?.type === "terminal")
    return [{ action: "search", label: text("panes.tools.searchTerminal"), icon: Search }];
  if (content?.type !== "work" || isHtmlBrowserTarget(content.target)) return [];

  const kind = (content.target as { kind?: string } | null)?.kind;
  if (kind === "files" && fileManager)
    return [
      { action: "open", label: text("panes.tools.openIn", { app: fileManager }), icon: FolderOpen },
    ];
  if (kind !== "file") return [];

  const tools: PaneTool[] = [
    {
      action: "download",
      label: text("panes.tools.download"),
      icon: Download,
      description: text("panes.tools.downloadDescription"),
    },
  ];
  if (fileManager)
    tools.push(
      { action: "open", label: text("panes.tools.openDefault"), icon: SquareArrowOutUpRight },
      {
        action: "reveal",
        label: text("panes.tools.revealIn", { app: fileManager }),
        icon: FolderOpen,
      },
    );
  return tools;
}
