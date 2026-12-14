/**
 * What a Pane's content reads of the Pane around it: its state, address and target, the ways it
 * opens other targets, whether it is shown and has the keyboard, and its toasts and keyboard
 * actions. The Pane root (`shell/pane-root`) provides one for each Pane it draws.
 */

import type { FileLocation } from "@stoa/agent-core/host-file-location";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { PaneTarget } from "@stoa/agent-core/pane-target";
import type { ShortcutRouter } from "@stoa/agent-core/shortcut-router";
import { type Accessor, createContext, readContext } from "@stoa/view";
import type { Toaster } from "../shell/toast";

/** A Pane shown in full, or a read-only conversation shown without its Composer. */
export type PaneHost = "main" | "sheet";

export interface PaneScope {
  serverId: string;
  /** The Pane's state, which lives as long as the Pane. */
  model: PaneModel;
  workspaceId: string;
  tabId: string;
  /** Where a draft or file Pane works. */
  workspaceDirectory?: string;
  host: PaneHost;
  target: Accessor<PaneTarget>;
  /** The Pane is shown in its Tab, and the Tab is the one shown. */
  shown: Accessor<boolean>;
  /** The Pane is shown and is the focused Pane of its Tab, so it takes the keyboard. */
  interactive: Accessor<boolean>;
  /** The Pane's own toasts. */
  toast: Toaster;
  /** The Pane's keyboard actions: its shortcuts dispatch here and its content handles them. */
  keys: ShortcutRouter;
  openTab(target: PaneTarget): void;
  /** Takes the agent's `/clear` (a new draft) and a draft's first send (its agent). */
  retargetCurrentTab(target: PaneTarget): void;
  openFileInWorkspace(location: FileLocation): void;
}

export const PaneContext = createContext<PaneScope | null>(null, "agent-pane");

/** The Pane around the calling view. */
export function paneScope(): PaneScope {
  const pane = readContext(PaneContext);
  if (!pane) throw new Error("The view is not inside an Agent Pane");
  return pane;
}
