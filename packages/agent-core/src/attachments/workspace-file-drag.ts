/**
 * A workspace file dragged from the explorer to a Composer. The drag carries the file (or its
 * selected lines) with the Host and workspace it is in, and a Composer takes it only from its own.
 */
import { isWorkspaceFile } from "@stoa/agent-core/file-attachment";
import type { WorkspaceFileAttachment } from "./types";

/** The drag data's type. */
export const WORKSPACE_FILE_DRAG_TYPE = "application/x-stoa-workspace-file+json";

interface Origin {
  serverId: string;
  workspaceId: string;
}

export interface WorkspaceFileDrag extends Origin {
  version: 1;
  attachment: WorkspaceFileAttachment;
}

/** The drag data for `payload`. */
export function writeWorkspaceFileDrag(payload: WorkspaceFileDrag): string {
  const { serverId, workspaceId, attachment } = payload;
  return JSON.stringify({ version: 1, serverId, workspaceId, attachment });
}

const named = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The payload drag data carries, or null for anything else (another version, a bad selection). */
export function readWorkspaceFileDrag(data: string): WorkspaceFileDrag | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { version, serverId, workspaceId, attachment } = value as Partial<Record<string, unknown>>;
  if (version !== 1 || !named(serverId) || !named(workspaceId)) return null;
  if (!isWorkspaceFile(attachment)) return null;
  return { version: 1, serverId, workspaceId, attachment };
}

/** The file a drop attaches to a Composer at `serverId`/`workspaceId`: none from elsewhere. */
export function acceptWorkspaceFileDrop(
  drop: Origin & { payload: WorkspaceFileDrag },
): WorkspaceFileAttachment | null {
  const { payload } = drop;
  const here = payload.serverId === drop.serverId && payload.workspaceId === drop.workspaceId;
  return here ? payload.attachment : null;
}
