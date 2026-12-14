import type { AgentMessage } from "./agent-message.js";
import type { ToolCallDetail } from "./agent-types.js";

const headings: Record<AgentMessage["event"], string> = {
  message: "Message received",
  finished: "Agent finished",
  errored: "Agent errored",
  "permission-required": "Agent needs permission",
  closed: "Agent closed",
};

const summaryLength = 120;
/** How much of a long name is read to find its first words. */
const summaryScan = summaryLength * 4;

/** `text` on one line, cut to the summary length with an ellipsis; nothing for blank text. */
function oneLine(text: string): string | undefined {
  const flat = text.slice(0, summaryScan).replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  const whole = flat.length <= summaryLength && text.length <= summaryScan;
  if (whole) return flat;
  // Leave out a surrogate pair's first half that the cut separated from its second.
  const head = flat
    .slice(0, summaryLength - 1)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();
  return `${head}…`;
}

/** How a tool call that delivered another agent's message shows: what happened, and who sent it. */
export function buildAgentMessageDisplay({ event, sender, text }: AgentMessage): {
  displayName: string;
  summary?: string;
  detail: ToolCallDetail;
} {
  const summary = oneLine(sender.title ?? sender.id);
  const detail: ToolCallDetail = {
    type: "plain_text",
    text: `From agent: ${sender.id}\n\n${text}`,
  };
  return summary === undefined
    ? { displayName: headings[event], detail }
    : { displayName: headings[event], summary, detail };
}
