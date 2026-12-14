/**
 * Telling a person's own attachments from the context a scope adds to their Composer, and what the
 * context sends. The draft keeps only a person's own; the context belongs to its scope.
 */
import type {
  ChangeRequestContext,
  ContextAttachment,
  OwnAttachment,
  TrayAttachment,
} from "@stoa/agent-core/attachments/types";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";

const CHANGE_REQUEST_CONTEXT: ReadonlySet<string> = new Set(
  ["forge.change_request", "github.pull_request"].flatMap((forge) =>
    ["comment", "review", "check"].map((part) => `${forge}_${part}`),
  ),
);

/** Whether `item` is a comment, review or check of a change request attached as context. */
export function isChangeRequestContext(
  item: TrayAttachment | undefined,
): item is ChangeRequestContext {
  return item !== undefined && CHANGE_REQUEST_CONTEXT.has(item.kind);
}

/** Whether `item` is context a scope attached rather than something a person put in the draft. */
export function isContextAttachment(item: TrayAttachment | undefined): item is ContextAttachment {
  if (item?.kind === "review" || item?.kind === "browser_element") return true;
  return isChangeRequestContext(item);
}

/** The attachments a person put in the Composer, in order, without the scope's context. */
export function ownAttachments(items: readonly TrayAttachment[]) {
  return items.filter((item): item is OwnAttachment => !isContextAttachment(item));
}

/**
 * What a context attachment sends: a review as it is, a picked element or change-request part as
 * text under its title. Anything else is not context and sends nothing here.
 */
export function contextForAgent(item: TrayAttachment): AgentAttachment | null {
  const asText = (title: string, text: string): AgentAttachment => ({
    type: "text",
    mimeType: "text/plain",
    title,
    text,
  });
  if (item.kind === "review") return item.attachment;
  if (item.kind === "browser_element")
    return asText(`Browser element · ${item.attachment.tag}`, item.attachment.formatted);
  if (isChangeRequestContext(item)) return asText(item.title, item.text);
  return null;
}
