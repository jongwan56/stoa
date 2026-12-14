/**
 * What an attachment's labelled pill says: a mark for its kind, its name, and below the name what
 * it is (a file's type, an issue's number, a review's comment count).
 */
import type {
  ChangeRequestContextKind,
  ContextAttachment,
} from "@stoa/agent-core/attachments/types";
import { isChangeRequestContext } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { fileTypeLabel } from "@stoa/agent-core/file-formats";
import { getForgePresentation } from "@stoa/agent-core/git/forge";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import type { Icon } from "@/ui/icon";
import { CircleDot, FileText, GitPullRequest, MessageSquareCode, MousePointer2 } from "@/ui/icons";

export interface AttachmentPillContent {
  icon: Icon;
  title: string;
  subtitle: string;
}

const pill = (icon: Icon, title: string, subtitle: string): AttachmentPillContent => ({
  icon,
  title,
  subtitle,
});

function reviewPill(comments: number) {
  const count =
    comments === 1
      ? text("message.attachments.commentsOne")
      : text("message.attachments.commentsMany", { count: comments });
  return pill(MessageSquareCode, text("message.attachments.review"), count);
}

/** The pill of an attachment a sent message carried. */
export function getAgentAttachmentPillContent(sent: AgentAttachment): AttachmentPillContent {
  if (sent.type === "review") return reviewPill(sent.comments.length);
  if (sent.type === "uploaded_file") {
    const type = fileTypeLabel(sent.fileName) ?? text("message.attachments.file");
    return pill(FileText, sent.fileName, type);
  }
  if (sent.type === "text") {
    const issue = sent.externalResource;
    if (issue) return pill(CircleDot, issue.title, `${issue.providerLabel} ${issue.identifier}`);
    const title = sent.title ?? text("message.attachments.textAttachment");
    return pill(FileText, title, text("message.attachments.text"));
  }
  if (sent.type === "forge_change_request") {
    const forge = getForgePresentation(sent.forge ?? "github");
    const number = `${forge.changeRequestAbbrev} ${forge.numberPrefix}${sent.number}`;
    return pill(GitPullRequest, sent.title, number);
  }
  // An issue, from GitHub or another forge.
  return pill(
    CircleDot,
    sent.title,
    text("message.attachments.issueNumber", { number: sent.number }),
  );
}

/** What a change request's attached part is called, by its kind. */
const PART_NAMES: Record<ChangeRequestContextKind, "checkLogs" | "comment" | "review"> = {
  "forge.change_request_check": "checkLogs",
  "github.pull_request_check": "checkLogs",
  "forge.change_request_comment": "comment",
  "github.pull_request_comment": "comment",
  "forge.change_request_review": "review",
  "github.pull_request_review": "review",
};

/** The pill of context a scope attached to the Composer. */
export function getWorkspaceAttachmentPillContent(
  context: ContextAttachment,
): AttachmentPillContent {
  if (context.kind === "browser_element")
    return pill(MousePointer2, context.attachment.tag, text("composer.attachments.element"));
  if (isChangeRequestContext(context))
    return pill(
      FileText,
      context.title,
      text(`message.attachments.${PART_NAMES[context.kind]}` as const),
    );
  return reviewPill(context.commentCount);
}
