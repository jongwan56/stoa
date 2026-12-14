import type { StreamItem } from "@stoa/agent-core/transcript";
import { SPACING } from "@stoa/agent-core/ui-tokens";

export function getAssistantMessageSpacing({
  item,
  hasFooterBelow,
}: {
  item: StreamItem;
  hasFooterBelow?: boolean;
}): "compactBottom" | "default" {
  return hasFooterBelow && item.kind === "assistant_message" ? "compactBottom" : "default";
}

const work = new Set<StreamItem["kind"]>(["tool_call", "thought", "todo_list", "turn_summary"]);
function block(item: StreamItem) {
  if (work.has(item.kind)) return "work";
  if (item.kind === "assistant_message") return "answer";
  if (item.kind === "user_message") return "prompt";
  return "other";
}

export function getGapBetweenStreamItems(previous: StreamItem | null, next: StreamItem | null) {
  if (!previous || !next) return 0;
  const before = block(previous);
  const after = block(next);
  if (before === "work" && after === "work") return 0;
  if (before === "prompt" && after === "prompt") return SPACING[1];
  if ((before === "work" && after === "answer") || (before === "answer" && after === "work"))
    return SPACING[1];
  return SPACING[4];
}
