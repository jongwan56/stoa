import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import {
  contextForAgent,
  isContextAttachment,
} from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { workspaceFileForAgent } from "@stoa/agent-core/file-attachment";
import { forgeItemForAgent } from "@stoa/agent-core/forge-attachment";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";

/**
 * What the tray's attachments send, in order: the images (a person's own and a picked element's
 * screenshot) and everything else as the agent's attachments.
 */
export function attachmentsToSend(items: readonly TrayAttachment[]) {
  const images: KeptAttachment[] = [];
  const attachments: AgentAttachment[] = [];
  const append = (attachment: AgentAttachment | null) => {
    if (attachment) attachments.push(attachment);
  };

  for (const entry of items) {
    if (isContextAttachment(entry)) {
      if (entry.kind === "browser_element" && entry.attachment.screenshot)
        images.push(entry.attachment.screenshot);
      append(contextForAgent(entry));
    } else {
      switch (entry.kind) {
        case "image":
          images.push(entry.metadata);
          break;
        case "local_file":
          throw new Error("Unprepared file");
        case "file":
          attachments.push(entry.attachment);
          break;
        case "workspace_file":
          attachments.push(workspaceFileForAgent(entry));
          break;
        default:
          attachments.push(forgeItemForAgent(entry.item));
      }
    }
  }
  return { images, attachments };
}
