/**
 * The conversation's rows for what the agent did: a tool call, its reasoning, and a change to its
 * task list. Each is a one-line row that opens to its details.
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import { revealedText } from "@stoa/agent-core/revealed-text";
import {
  reasoningToolCall,
  type ToolCallFacts,
  toolCallCard,
} from "@stoa/agent-core/tool-card-data";
import type { TaskActivity, ThoughtItem, TodoEntry } from "@stoa/agent-core/transcript";
import { type Accessor, type Child, computed, For, Show, signal, untrack } from "@stoa/view";
import { Check, CheckSquare, CircleDot, Plus } from "@/ui/icons";
import { TOOL_CALL_GLYPHS } from "../icons/tool-call-icon";
import { CallDetails } from "../tool-calls/call-details";
import { callSheet } from "../tool-calls/call-sheet-host";
import { callDisclosure } from "../tool-calls/expansion";
import { TaskRow } from "../tracks/task-row";
import { disclosureHold } from "./disclosure";
import { ExpandableBadge } from "./expandable-badge";

export interface ToolCallRowProps extends ToolCallFacts {
  itemId: string;
  /** Open until the reader closes it, as reasoning is when the settings show it open. */
  initiallyOpen?: boolean;
  /** Opens in place on a compact screen too, where calls otherwise open in a sheet. */
  inline?: boolean;
  /** How tall the details grow before they scroll; 400px unless given. */
  maxDetailHeight?: number;
  /**
   * A call drawn inside its run. A call standing alone hands its open state to the run it later
   * starts; one inside a run has nothing to hand over.
   */
  grouped?: boolean;
  onOpenFilePath?(path: string): void;
}

/**
 * A tool call: its icon, name and what it acted on. Pressing it opens its details in place, or on
 * a compact screen in the conversation's tool call sheet. Whether it is open lives in the
 * conversation's disclosure, so it stays open as the row is drawn again. A call on a file offers to
 * open the file.
 */
export function ToolCallRow(props: Accessor<ToolCallRowProps>): Child {
  const disclosure = callDisclosure();
  const sheet = callSheet();
  const hold = disclosureHold();
  const card = computed(() => toolCallCard(props()));
  const inline = computed(() => Boolean(props().inline) || !isNarrowWindow());
  const open = computed(() => {
    const { itemId, initiallyOpen = false } = props();
    return disclosure().isOpen(itemId, initiallyOpen);
  });
  const details = computed(() => {
    const { detail, errorText, loading } = card();
    return { detail, error: errorText, loading, maxHeight: props().maxDetailHeight ?? 400 };
  });

  const toggle = () =>
    untrack(() => {
      const { itemId, initiallyOpen = false, grouped = false } = props();
      if (inline()) {
        const calls = disclosure();
        hold(() => calls.setOpen(itemId, !calls.isOpen(itemId, initiallyOpen), !grouped));
        return;
      }
      const { name, icon, detail, errorText, loading } = card();
      sheet.show({ name, icon, detail, error: errorText, loading });
    });
  const openFile = () =>
    untrack(() => {
      const path = card().filePath;
      if (path) props().onOpenFilePath?.(path);
    });

  return (
    <ExpandableBadge
      testID="tool-call-badge"
      state={() => {
        const shown = card();
        const { status, onOpenFilePath } = props();
        return {
          label: shown.name,
          secondaryLabel: shown.summary,
          icon: TOOL_CALL_GLYPHS[shown.icon],
          expanded: inline() && open(),
          interactive: shown.opens,
          opensFile: Boolean(shown.filePath && onOpenFilePath),
          hasDetails: inline() && shown.opens,
          loading: status === "running" || status === "executing",
          failed: status === "failed",
        };
      }}
      onToggle={toggle}
      onOpenFile={openFile}
      details={() => CallDetails(details)}
    />
  );
}

/**
 * The agent's reasoning as a tool row named Thinking, whose details are the reasoning's text. While it
 * streams, the text is revealed over the following frames.
 */
export function ReasoningRow(
  props: Accessor<{
    item: ThoughtItem;
    open: boolean;
    grouped?: boolean;
    maxDetailHeight?: number;
  }>,
): Child {
  const complete = computed(() => props().item.status === "ready");
  const shown = revealedText(
    () => props().item.text,
    () => !complete(),
  );
  return ToolCallRow(() => {
    const { item, open, grouped, maxDetailHeight } = props();
    return {
      itemId: item.id,
      ...reasoningToolCall(shown(), complete()),
      inline: open,
      initiallyOpen: open,
      grouped,
      maxDetailHeight,
    };
  });
}

const TASK_MARKS = {
  created: CheckSquare,
  added: Plus,
  started: CircleDot,
  completed: Check,
} as const;

/**
 * A change to the agent's task list: a list made ("Added 3 new tasks"), or a task added, started
 * or completed, named by the task. It opens to the whole list as it then stood.
 */
export function TaskChangeRow(
  props: Accessor<{ items: TodoEntry[]; activity: TaskActivity }>,
): Child {
  const hold = disclosureHold();
  const expanded = signal(false);
  const items = computed(() => props().items);
  return (
    <ExpandableBadge
      state={() => {
        const { activity } = props();
        const created = activity.type === "created";
        return {
          icon: TASK_MARKS[activity.type],
          label: created
            ? text("message.todo.activity.created", { count: activity.count })
            : text(`message.todo.activity.${activity.type}`),
          secondaryLabel: created ? undefined : activity.task,
          expanded: expanded(),
          interactive: true,
          hasDetails: true,
        };
      }}
      onToggle={() => hold(() => expanded.update((open) => !open))}
      details={() => (
        <div class="grid gap-1 p-2">
          <Show
            when={() => items().length > 0}
            fallback={<p class="text-ui text-muted-foreground">{text("message.todo.empty")}</p>}
          >
            <For each={items} keyBy={(task, index) => task.id ?? `${index}:${task.text}`}>
              {(task) => TaskRow(() => ({ task: task() }))}
            </For>
          </Show>
        </div>
      )}
    />
  );
}
