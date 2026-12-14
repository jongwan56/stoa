import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";

type UploadedFile = Extract<AgentAttachment, { type: "uploaded_file" }>;

// `<uploads root>/<YYYY-MM-DD>/<attachment ID>/<name>`, where the Daemon keeps an upload.
const UPLOAD_PATH =
  /^(?:[A-Za-z]:)?[\\/](?:.*[\\/])?uploads[\\/]\d{4}-\d{2}-\d{2}[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]([^\\/\r\n]+)$/i;

/**
 * Splits off the files a user uploaded with a message. They reach the agent as their paths
 * pasted at the end of the message, one per line, as Claude Code and Codex receive a file pasted
 * or dragged into their terminal, so the agent's own record of the message names them. The files
 * come back in the order they were sent, with the words before them.
 */
export function splitUploadedFiles(text: string): { text: string; files: UploadedFile[] } {
  let rest = text.trimEnd();
  const files: UploadedFile[] = [];
  for (;;) {
    const lineStart = rest.lastIndexOf("\n") + 1;
    const line = rest.slice(lineStart);
    const upload = UPLOAD_PATH.exec(line);
    if (!upload) break;
    const [, id = "", fileName = ""] = upload;
    files.unshift({
      type: "uploaded_file",
      id: id.toLowerCase(),
      fileName,
      mimeType: "",
      size: 0,
      path: line,
    });
    rest = rest.slice(0, lineStart).trimEnd();
  }
  return files.length > 0 ? { text: rest, files } : { text, files };
}
