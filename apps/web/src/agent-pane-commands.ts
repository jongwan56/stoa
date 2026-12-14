import {
  type Accessor,
  createContext,
  effect,
  onCleanup,
  readContext,
  signal,
  untrack,
} from "@stoa/view";
import { surfaceActive } from "./ui/surface";

/** Pane chrome (the desktop Pane header, the compact header menu) asks its Agent, Terminal or
 * work surface: conversation or output search, or a file Pane's download, open and reveal. */
export type AgentPaneCommand = "search" | "download" | "open" | "reveal";

export interface PaneCommandRequest {
  paneId: string;
  action: AgentPaneCommand;
}

export const PaneCommandQueue = createContext<{
  pending: Accessor<PaneCommandRequest | null>;
  take: (request: PaneCommandRequest) => boolean;
} | null>(null, "pane-command-queue");

/** Names the Agent conversation whose find control accepts chrome commands. */
export const ConversationCommandPane = createContext<string | null>(
  null,
  "conversation-command-pane",
);

/** Holds the latest tool request until the selected Pane's surface can handle it. */
export function createPaneCommandQueue(isSelected: (paneId: string) => boolean) {
  const pending = signal<PaneCommandRequest | null>(null);
  return {
    pending,
    request: (paneId: string, action: AgentPaneCommand) => pending.set({ paneId, action }),
    clear: () => pending.set(null),
    take(request: PaneCommandRequest) {
      if (pending.peek() !== request || !isSelected(request.paneId)) return false;
      pending.set(null);
      return true;
    },
  };
}

/** Handles the Pane's commands while the current scope lives. */
export function agentPaneCommands(
  paneId: string,
  handle: (command: AgentPaneCommand) => void,
  ready: (command: AgentPaneCommand) => boolean = () => true,
) {
  const queue = readContext(PaneCommandQueue);
  if (!queue) return;
  const active = surfaceActive();
  effect(() => {
    const request = queue.pending();
    if (request?.paneId !== paneId || !active() || !ready(request.action)) return;
    // Wait for the selected Pane to mount and for a menu's closing event to finish.
    const frame = window.requestAnimationFrame(() => {
      if (untrack(active) && untrack(() => ready(request.action)) && queue.take(request))
        handle(request.action);
    });
    onCleanup(() => window.cancelAnimationFrame(frame));
  });
}
