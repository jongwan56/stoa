/**
 * What an Agent Pane's screens ask of Stoa rather than of the agent: opening other Panes and
 * screens, files, downloads, forks and the images a prompt sent. The Pane's controller provides
 * them on the Pane's model while its conversation is connected.
 */
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import type { ForkBoundary, ForkTarget } from "@stoa/agent-core/fork-boundary";
import { livePaneModels } from "@stoa/agent-core/pane-model";
import type { DraftAgentSetup } from "@stoa/agent-core/pane-target";
import { text } from "./i18n/text";

/** Where a Stoa-owned action reports its progress or failure inside its Pane. */
export interface PaneReport {
  info(message: string): void;
  error(cause: unknown): void;
}

/** A fork the Fork menu asked for: where it opens and the completed turn it ends at. */
export interface ForkSessionRequest {
  target: ForkTarget;
  boundary?: ForkBoundary;
}

/** A screen an Agent Pane opens beside itself: a file, the file explorer or a new agent's draft. */
export type WorkScreenTarget =
  | { kind: "file"; path: string; lineStart?: number; lineEnd?: number; view?: "source" }
  | { kind: "files"; path?: string }
  | {
      kind: "draft";
      draftId: string;
      /** A fresh agent from Stoa's new-Pane menu or an agent's `/clear`, not a fork. */
      newAgent?: boolean;
      placement?: "workspace";
      setup?: DraftAgentSetup;
      attachments: ContextAttachment[];
      /** An agent command typed in a Stoa Terminal that resumes a session it did not name: the
       * Pane lists stored sessions to choose one, of every directory with `all`. */
      resume?: { all: boolean; query?: string };
      /** An agent command typed in a Stoa Terminal whose session starts: the Pane becomes that
       * agent once it runs. */
      launching?: true;
    };

/** An image a user message sent: the message's ID on its row and the image's position among
 * those its agent read. */
export type PaneAttachmentRef = { messageId: string; index: number };

export interface AgentServices {
  client: StoaDaemonClient;
  /** Reads a page of the agent's record into the Pane's conversation. */
  history(options: unknown): Promise<unknown>;
  openSubagent(id: string): Promise<void>;
  /** Focuses the Pane Stoa shows for an agent on this Host, by its agent ID (its Pane ID); in a
   * subagent's Pane, the agent it projects is its parent. Rejects when Stoa shows no such Pane. */
  openAgent(agentId: string): Promise<void>;
  /** Whether `openAgent` can focus a Pane for that agent. */
  canOpenAgent(agentId: string): boolean;
  /** Forks the agent's own native session; false when its Host cannot fork that agent. */
  forkSession(request: ForkSessionRequest): Promise<boolean>;
  openScreen?(target: WorkScreenTarget): Promise<void>;
  openChanges?(): void;
  openFile(
    path: string,
    options?: { lineStart?: number; lineEnd?: number; directory?: boolean },
  ): void;
  notify(cause: unknown): void;
  /** Downloads a file of the Pane's directory. */
  downloadFile(cwd: string, path: string, report: PaneReport): Promise<void>;
  /** Where the client reads an image a user message sent, which the Host reads from the agent's
   * native record. */
  attachmentUrl(attachment: PaneAttachmentRef): Promise<string>;
  /** Marks the agent's turn as being stopped; the number settles that request. */
  beginCancellation(): number;
  settleCancellation(requestId: number): void;
}

/** The services of the Pane whose connection is `serverId`, while it is connected; otherwise null. */
export function findServices(serverId: string): AgentServices | null {
  for (const model of livePaneModels()) {
    const services = model.serverId === serverId ? model.services.peek() : null;
    if (services) return services;
  }
  return null;
}

/** The services of the Pane whose connection is `serverId`, which must be connected. */
export function getServices(serverId: string): AgentServices {
  const found = findServices(serverId);
  if (!found) throw new Error(text("common.errors.conversationClosed"));
  return found;
}
