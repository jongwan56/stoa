import { isTurnBoundary } from "@stoa/agent-core/agent-stream/turn-membership";
import {
  type FoldedRows,
  type FoldedRun,
  foldRows,
  foldSettledRuns,
} from "@stoa/agent-core/tool-calls/detail-level/projection";
import type { ConversationDetail } from "./pane-settings";
import type { StreamItem, UserMessageItem } from "./transcript";
import { collapseTurns, type TurnCollapse } from "./turn-folding";
import { splitUploadedFiles } from "./uploaded-files";

type DisplayRequest = {
  tail: StreamItem[];
  head: StreamItem[];
  display: ConversationDetail;
  autoExpandReasoning?: boolean;
  expandedTurnHostIds: ReadonlySet<string>;
  isTurnActive: boolean;
  activeTurnId?: string | null;
};

type GroupLookup = FoldedRows["groupsByHostId"];
type FoldedTurns = Omit<TurnCollapse, "tail">;

const noTurns: FoldedTurns = {
  nestedItemIds: new Set(),
  hostIdByFoldedMessageId: new Map(),
  hostIdByHiddenRowId: new Map(),
  summaryRowsByHostId: new Map(),
};

const spokenTranscript =
  /^\s*<spoken-input>([\s\S]*?)<\/spoken-input>(?:\s*<instruction>This message was spoken by the user\.[\s\S]*?<\/instruction>)?\s*$/;

function displayUserMessage(message: UserMessageItem): UserMessageItem {
  // Stored voice messages may carry an instruction suffix that belongs to their original request.
  const [, spoken] = spokenTranscript.exec(message.text) ?? [];
  const result = splitUploadedFiles(spoken === undefined ? message.text : spoken.trim());
  if (!result.files.length) {
    return spoken === undefined ? message : { ...message, text: result.text };
  }
  const alreadyAttached = new Set<string>();
  for (const item of message.attachments ?? []) {
    if (item.type === "uploaded_file") alreadyAttached.add(item.id);
  }
  return {
    ...message,
    text: result.text,
    attachments: [
      ...(message.attachments ?? []),
      ...result.files.filter(({ id }) => !alreadyAttached.has(id)),
    ],
  };
}

function forDisplay(row: StreamItem): StreamItem {
  if (row.kind === "user_message") return displayUserMessage(row);
  if (row.kind !== "tool_call" || row.payload.source !== "agent") return row;
  const message = row.payload.data.agentMessage;
  if (message?.event !== "message") return row;
  const { id, turnId, timelineCursor, timestamp } = row;
  return {
    kind: "user_message",
    id,
    turnId,
    timelineCursor,
    timestamp,
    text: message.text,
    sender: message.sender,
  };
}

function readingHosts(visible: Iterable<StreamItem>, groups: GroupLookup) {
  const aliases = new Map<string, string>();
  for (const visibleRow of visible) {
    const group = groups.get(visibleRow.id);
    if (group) {
      for (const member of group.run.calls) {
        if (member.id !== visibleRow.id) aliases.set(member.id, visibleRow.id);
      }
    }
  }
  return aliases;
}

function isNewestTurnActive(projection: FoldedRows, request: DisplayRequest) {
  const retained = projection.tail.at(-1) ?? null;
  const streaming = projection.head[0];
  const retainedId = retained?.turnId;
  if (!streaming)
    return (
      request.isTurnActive && (retainedId === undefined || retainedId === request.activeTurnId)
    );
  if (retainedId && request.activeTurnId && retainedId !== request.activeTurnId) return false;
  return !isTurnBoundary(retained, streaming);
}

function visibleGroups(groups: GroupLookup, hidden: ReadonlySet<string>) {
  let size = groups.size;
  for (const id of hidden) if (groups.has(id)) size -= 1;
  return {
    size,
    has: (id: string) => !hidden.has(id) && groups.has(id),
    get: (id: string): FoldedRun | undefined => (hidden.has(id) ? undefined : groups.get(id)),
  };
}

export function createConversationPresentation() {
  const rows = new WeakMap<StreamItem, StreamItem>();
  const sequences = new WeakMap<StreamItem[], StreamItem[]>();

  function projectRows(source: StreamItem[]) {
    const existing = sequences.get(source);
    if (existing) return existing;
    let changed: StreamItem[] | undefined;
    for (const [index, row] of source.entries()) {
      let rendered = rows.get(row);
      if (!rendered) {
        rendered = forDisplay(row);
        rows.set(row, rendered);
      }
      if (rendered !== row) changed ??= source.slice(0, index);
      changed?.push(rendered);
    }
    const result = changed ?? source;
    sequences.set(source, result);
    return result;
  }

  function prepare(tail: StreamItem[], level: "overview" | "detailed", expand: boolean) {
    const groups = foldSettledRuns(level, tail, expand);
    const aliases = groups
      ? readingHosts(groups.grouped.tail, groups.grouped.groupsByHostId)
      : new Map<string, string>();
    return { tail, level, expand, groups, aliases };
  }

  let committed: ReturnType<typeof prepare> | undefined;
  let fold:
    | { source: StreamItem[]; open: boolean; expanded: ReadonlySet<string>; result: TurnCollapse }
    | undefined;

  return (request: DisplayRequest) => {
    const level = request.display === "full" ? "detailed" : "overview";
    const tail = projectRows(request.tail);
    const head = projectRows(request.head);
    const expand = request.autoExpandReasoning === true;
    if (
      !committed ||
      committed.tail !== tail ||
      committed.level !== level ||
      committed.expand !== expand
    ) {
      committed = prepare(tail, level, expand);
    }

    const projection = foldRows({
      level,
      tail,
      head,
      settled: committed.groups,
      isTurnActive: request.isTurnActive,
    });
    let visible = projection.tail;
    let turns = noTurns;
    if (request.display === "collapseTurns") {
      const open = isNewestTurnActive(projection, request);
      const expanded = request.expandedTurnHostIds;
      if (!fold || fold.source !== visible || fold.open !== open || fold.expanded !== expanded) {
        const result = collapseTurns({
          tail: visible,
          isLatestTurnOpen: open,
          expandedHostIds: expanded,
          getGroupedCalls: (row) => projection.groupsByHostId.get(row)?.run.calls,
          previousSummaryRowsByHostId:
            fold?.result.summaryRowsByHostId ?? noTurns.summaryRowsByHostId,
        });
        fold = { source: visible, open, expanded, result };
      }
      visible = fold.result.tail;
      turns = fold.result;
    }

    const last = projection.tail.at(-1);
    const liveHosts = readingHosts(
      last ? [last, ...projection.head] : projection.head,
      projection.groupsByHostId,
    );
    const historyHosts = committed.aliases;
    const unfolded = turns.nestedItemIds;
    const folded = turns.hostIdByHiddenRowId;
    return {
      tail: visible,
      head: projection.head,
      groupsByHostId: unfolded.size
        ? visibleGroups(projection.groupsByHostId, unfolded)
        : projection.groupsByHostId,
      historyGroupUpdatesByHostId: unfolded.size
        ? visibleGroups(projection.historyGroupUpdatesByHostId, unfolded)
        : projection.historyGroupUpdatesByHostId,
      turns,
      readingRowReplacements: {
        get(id: string) {
          if (unfolded.has(id)) return undefined;
          const host = liveHosts.get(id) ?? historyHosts.get(id);
          return folded.get(id) ?? (host === undefined ? undefined : (folded.get(host) ?? host));
        },
      },
    };
  };
}
