import type { ContextAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import { isChangeRequestContext } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { dropContextAttachments } from "./context-attachments";

export function contextAttachmentKey(item: ContextAttachment): string {
  if (item.kind === "review") {
    const { cwd, mode, baseRef, comments } = item.attachment;
    const lines = comments.map(({ filePath, side, lineNumber, body }) => [
      filePath,
      side,
      lineNumber,
      body,
    ]);
    return JSON.stringify(["review", cwd, mode, baseRef ?? null, item.reviewDraftKey, lines]);
  }
  if (item.kind === "browser_element") {
    const { url, selector, tag, text, outerHTML, comment } = item.attachment;
    return JSON.stringify([
      "browser_element",
      url,
      selector,
      tag,
      text,
      outerHTML,
      comment ?? null,
    ]);
  }
  return JSON.stringify([item.kind, item.id]);
}

type CapturedContext = Exclude<ContextAttachment, { kind: "review" }>;
export function isCapturedContext(item: TrayAttachment): item is CapturedContext {
  return item.kind === "browser_element" || isChangeRequestContext(item);
}

export function consumeCapturedContext(items: readonly TrayAttachment[]): void {
  const sent = new Set(items.filter(isCapturedContext).map(contextAttachmentKey));
  if (!sent.size) return;
  dropContextAttachments((item) => sent.has(contextAttachmentKey(item)));
}
