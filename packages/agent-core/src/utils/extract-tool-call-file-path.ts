import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";

const readers = new Set(
  "bat cat column file head less md5 md5sum more nl od sha1sum sha256sum shasum stat tac tail wc xxd".split(
    " ",
  ),
);
const complexCommand = /[|><&;`$()]/;
const singleFlag = /^-[a-z]$/i;

function argumentPath(command: string) {
  if (complexCommand.test(command)) return null;
  const parts = command.trim().split(/\s+/);
  const program = parts.shift();
  if (!program || !readers.has(program)) return null;
  const path = parts.pop();
  if (!path || path.startsWith("-")) return null;

  const previous = parts.pop();
  if (previous && !previous.startsWith("-") && !singleFlag.test(parts.at(-1) ?? "")) return null;
  return path;
}

export function extractToolCallFilePath(detail: ToolCallDetail | undefined) {
  if (detail?.type === "shell") return argumentPath(detail.command);
  if (detail?.type === "read" || detail?.type === "edit" || detail?.type === "write")
    return detail.filePath || null;
  return null;
}
