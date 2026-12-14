import { createContext, readContext } from "@stoa/view";
import type { openAgentSocket } from "../agent-direct";
import type { queryGit } from "../components/git-surface";
import type { TerminalSource } from "../components/terminal-surface";

/**
 * Where a shell's Panes get what their Host sends. Each surface asks the Host itself unless the
 * page answers in the Host's place, as the static demo (`src/demo`) does.
 */
export interface PaneSources {
  /** Opens an Agent Pane's connection. */
  agentSocket?: typeof openAgentSocket;
  /** Answers a Git Pane's queries. */
  git?: typeof queryGit;
  /** The Terminal a Pane shows in place of its Host's PTY. */
  terminal?: (paneId: string) => TerminalSource;
}

export const PaneSourcesContext = createContext<PaneSources>({}, "pane-sources");

export function paneSources(): PaneSources {
  return readContext(PaneSourcesContext);
}
