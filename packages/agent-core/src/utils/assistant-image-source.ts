import { localImagePath } from "@stoa/agent-core/attachment-source";
import { hostFileRead } from "@stoa/agent-core/host-file-location";

type Local = { kind: "file_rpc"; cwd: string; path: string };
type Remote = { kind: "direct"; uri: string };
export type AssistantImageSourceResolution = Local | Remote;
const browserSource = /^(?:https?:|data:|blob:)/i;

export function resolveAssistantImageSource({
  source,
  workspaceRoot,
}: {
  source: string;
  workspaceRoot?: string;
}): AssistantImageSourceResolution | null {
  const uri = source.trim();
  if (uri.length === 0) return null;
  if (browserSource.test(uri)) return { kind: "direct", uri };
  const location = hostFileRead(localImagePath(uri), workspaceRoot);
  return location ? { ...location, kind: "file_rpc" } : null;
}
