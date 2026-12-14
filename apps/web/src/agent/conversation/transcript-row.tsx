/**
 * One row of the conversation as its view: what the row is (a message, an answer, a tool call or
 * a run of them, a notice…) inside the reading column, indented behind the rail of the turn that
 * folded it when it was opened there, and the turn's footer under a turn's last row.
 */

import type { OpenRuns } from "@stoa/agent-core/call-disclosure";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import type { StreamLayoutItem } from "@stoa/agent-core/conversation-layout";
import type { PaneLinks } from "@stoa/agent-core/document-links";
import { text } from "@stoa/agent-core/i18n/text";
import { imageOccurrenceKey } from "@stoa/agent-core/image-acquisitions";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { Toaster } from "@stoa/agent-core/toast";
import type { FoldedRun } from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import { planOutcome, toolCallFacts } from "@stoa/agent-core/tool-card-data";
import {
  type AssistantMessageItem,
  getStreamItemMessageId,
  type StreamItem,
} from "@stoa/agent-core/transcript";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, Show, untrack } from "@stoa/view";
import type { CommandHints } from "../panels/agent-commands";
import { PlanCard } from "../prompts/plan-card";
import { AssistantMessage, ConversationMarkdown } from "../stream/assistant-message";
import { DisclosureHolding, type RowHold } from "../stream/disclosure";
import { INDENT_RAIL_CLASS, INDENT_RAIL_STYLE } from "../stream/indent-rail";
import { CompactionMarker, Notification, SpeakMessage } from "../stream/notices";
import { ReasoningRow, TaskChangeRow, ToolCallRow } from "../stream/tool-call";
import { ToolCallGroupRow, TurnWorkRow } from "../stream/tool-call-group";
import { CompletedTurnFooterRow, type TurnForkHandler } from "../stream/turn-footer";
import { UnsupportedItemRow } from "../stream/unsupported-item";
import { UserMessage } from "../stream/user-message";

/** The reading column every row and the conversation's notices sit in. */
export const TRANSCRIPT_COLUMN = "w-full max-w-composer self-center px-2";

/** Where a row stands against an opened turn's rail. */
export type TurnRail = "none" | "openedHost" | "nested" | "lastNested";

/** What every row of one conversation draws with. Accessors are read where a row needs them. */
export interface RowContext {
  agentId: Accessor<string>;
  serverId: Accessor<string>;
  cwd: Accessor<string>;
  workspaceRoot: Accessor<string>;
  capabilities: Accessor<AgentCapabilityFlags | undefined>;
  client: Accessor<StoaDaemonClient | null>;
  /** The Pane's state, which names the agents that send messages in. */
  model: PaneModel | null;
  /** The conversation is only read here, as in a shared Pane: nothing rewinds it. */
  readOnly: Accessor<boolean>;
  /** The Pane's own toasts, which say why a rewind failed. */
  paneToast: Toaster | null;
  /** Messages still on their way to the Host, by the id the client gave them. */
  pendingClientIds: Accessor<ReadonlySet<string>>;
  autoExpandThoughts: Accessor<boolean>;
  /** Where the links of answers and plan cards lead. */
  links: PaneLinks;
  /** The agent's commands, which a link in an answer puts in the Composer. */
  commands: Accessor<CommandHints | null>;
  /** The message find has selected: its answer shows whole. */
  findMessageId: Accessor<string | null>;
  /** The run of calls folded under row `id`, if one is. */
  run(id: string): FoldedRun | undefined;
  openRuns: Accessor<OpenRuns>;
  toggleRun(id: string, open: boolean): void;
  toggleTurn(id: string, open: boolean): void;
  openToolPath(path: string): void;
  supportsTimelineCursor: Accessor<boolean>;
  forkTurn: Accessor<TurnForkHandler | undefined>;
}

type Activity = Extract<StreamItem, { kind: "thought" | "tool_call" }>;

/** Which view draws a row; a row is made anew only when this changes. */
function viewOf(row: StreamItem, context: RowContext): string {
  if (row.kind !== "tool_call") return row.kind;
  if (context.run(row.id)) return "run";
  const { name, detail } = row.payload.data;
  if (name === "speak" && detail.type === "unknown" && typeof detail.input === "string") {
    if (detail.input.trim()) return "speak";
  }
  if (detail.type === "plan" || detail.type === "image_generation") return detail.type;
  return "tool_call";
}

function rowBody(
  kind: string,
  row: Accessor<StreamItem>,
  placement: Accessor<StreamLayoutItem>,
  context: RowContext,
): Child {
  const as = <K extends StreamItem["kind"]>(_kind: K) =>
    row as Accessor<Extract<StreamItem, { kind: K }>>;
  switch (kind) {
    case "assistant_message": {
      const answer = as("assistant_message");
      return AssistantMessage(() => {
        const item: AssistantMessageItem = answer();
        const layout = placement();
        return {
          text: item.text,
          phase: layout.phase,
          whole: context.findMessageId() === getStreamItemMessageId(item),
          occurrenceKey: imageOccurrenceKey({
            agentId: context.agentId(),
            itemId: item.id,
          }),
          spacing: layout.assistantSpacing,
          links: context.links,
          commands: context.commands() ?? undefined,
          client: context.client(),
          workspaceRoot: context.workspaceRoot(),
          serverId: context.serverId(),
        };
      });
    }
    case "user_message": {
      const message = as("user_message");
      return UserMessage(() => {
        const item = message();
        const sent = item.clientMessageId;
        return {
          row: item,
          serverId: context.serverId(),
          agentId: context.agentId(),
          model: context.model,
          client: context.client(),
          capabilities: context.capabilities(),
          readOnly: context.readOnly(),
          pending: sent !== undefined && context.pendingClientIds().has(sent),
          toast: context.paneToast,
        };
      });
    }
    case "thought": {
      const thought = as("thought");
      return ReasoningRow(() => ({ item: thought(), open: context.autoExpandThoughts() }));
    }
    case "run": {
      const call = row as Accessor<Activity>;
      const run = computed(() => context.run(call().id));
      return (
        <Show when={run}>
          {(group: Accessor<FoldedRun>) =>
            ToolCallGroupRow(() => ({
              group: group(),
              expanded: context.openRuns().has(group().run.id),
              onExpandedChange: context.toggleRun,
              cwd: context.cwd(),
              onOpenFilePath: context.openToolPath,
            }))
          }
        </Show>
      );
    }
    case "speak": {
      const call = as("tool_call");
      return SpeakMessage(() => {
        const { detail } = call().payload.data;
        return {
          message:
            detail.type === "unknown" && typeof detail.input === "string" ? detail.input : "",
        };
      });
    }
    case "plan": {
      const call = as("tool_call");
      return PlanCard(() => {
        const { detail, status, metadata } = call().payload.data;
        return {
          testID: "timeline-plan-card",
          text: detail.type === "plan" ? detail.text : "",
          outcome: planOutcome(status, metadata),
          links: context.links,
        };
      });
    }
    case "tool_call":
    case "image_generation": {
      const call = as("tool_call");
      const tool = () =>
        ToolCallRow(() => ({
          itemId: call().id,
          ...toolCallFacts(call(), context.cwd()),
          onOpenFilePath: context.openToolPath,
        }));
      if (kind === "tool_call") return tool();
      const completed = computed(() => call().payload.data.status === "completed");
      const path = computed(() => {
        const { detail } = call().payload.data;
        return detail.type === "image_generation" ? detail.path : null;
      });
      return (
        <Show when={completed} fallback={tool}>
          <Show
            when={path}
            fallback={
              <p class="py-2 text-ui text-muted-foreground">
                {text("agentStream.imageGeneration.unavailable")}
              </p>
            }
          >
            {(saved: Accessor<string>) =>
              ConversationMarkdown(() => ({
                text: `![${text("agentStream.imageGeneration.image")}](<${encodeURIComponent(saved())}>)`,
                links: context.links,
                client: context.client(),
                workspaceRoot: context.workspaceRoot(),
                serverId: context.serverId(),
                unavailableImageText: text("agentStream.imageGeneration.unavailable"),
              }))
            }
          </Show>
        </Show>
      );
    }
    case "turn_summary": {
      const turn = as("turn_summary");
      return TurnWorkRow(() => ({ turn: turn(), setExpanded: context.toggleTurn }));
    }
    case "notification": {
      const notice = as("notification");
      return Notification(() => {
        const { level, message, markdown } = notice();
        return { level, message, markdown };
      });
    }
    case "todo_list": {
      const tasks = as("todo_list");
      return TaskChangeRow(() => ({ items: tasks().items, activity: tasks().activity }));
    }
    case "turn_outcome":
      return null;
    case "compaction": {
      const marker = as("compaction");
      return CompactionMarker(() => {
        const { status, trigger, preTokens } = marker();
        return { status, trigger, preTokens };
      });
    }
    case "unsupported": {
      const item = as("unsupported");
      return UnsupportedItemRow(() => ({
        kind: item().itemKind,
        raw: item().raw,
        truncated: item().truncated,
      }));
    }
    default:
      return null;
  }
}

const RAIL_STYLE = { ...INDENT_RAIL_STYLE };

/**
 * A conversation row: its view in the reading column, the turn rail around it when it stands in an
 * opened turn, and the turn's footer when the row ends a finished turn. Its disclosures keep the
 * row in place on screen through `hold`.
 */
export function TranscriptRow(props: {
  row: Accessor<StreamItem>;
  placement: Accessor<StreamLayoutItem | undefined>;
  rail: Accessor<TurnRail>;
  context: RowContext;
  hold: RowHold;
}): Child {
  const { context } = props;
  const kind = computed(() => viewOf(props.row(), context));
  const placed = computed(() => props.placement() !== undefined);
  const placement = () => props.placement() as StreamLayoutItem;
  const nested = computed(() => {
    const rail = props.rail();
    return rail === "nested" || rail === "lastNested";
  });
  const carriesRail = computed(() => {
    const rail = props.rail();
    return rail === "openedHost" || rail === "nested";
  });
  const railStyle = () =>
    carriesRail() ? { ...RAIL_STYLE, paddingBottom: `${placement().gapBelow}px` } : RAIL_STYLE;
  const footer = computed(() => props.placement()?.completedFooter ?? null);

  const drawn = () => {
    const shown = kind();
    const indented = nested();
    return untrack(() => {
      const body = rowBody(shown, props.row, placement, context);
      return indented ? (
        <div class={INDENT_RAIL_CLASS} style={railStyle}>
          {body}
        </div>
      ) : (
        body
      );
    });
  };

  return (
    <DisclosureHolding.Provider value={props.hold}>
      <Show when={placed}>
        <Show when={() => kind() !== "turn_outcome"}>
          <div
            class={`flex flex-col ${TRANSCRIPT_COLUMN}`}
            style={() => ({ marginBottom: `${carriesRail() ? 0 : placement().gapBelow}px` })}
          >
            {drawn}
            <Show when={() => props.rail() === "openedHost"}>
              <div class={INDENT_RAIL_CLASS} style={railStyle} />
            </Show>
          </div>
        </Show>
        <Show when={footer}>
          {(host: Accessor<NonNullable<StreamLayoutItem["completedFooter"]>>) =>
            CompletedTurnFooterRow(() => ({
              items: host().items,
              timing: host().timing,
              outcome: host().outcome,
              startIndex: host().startIndex,
              supportsTimelineCursor: context.supportsTimelineCursor(),
              onForkAssistantTurn: context.forkTurn(),
            }))
          }
        </Show>
      </Show>
    </DisclosureHolding.Provider>
  );
}
