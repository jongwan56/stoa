/**
 * Rows that fold work: a run of tool calls, and a finished turn's activity. Each is named by what
 * the work did ("Changed 2 files and executed 3 shell commands").
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import {
  foldedRunLabel,
  runSummaryLabel,
} from "@stoa/agent-core/tool-calls/detail-level/overview/label";
import type { FoldedRun } from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import { toolCallFacts } from "@stoa/agent-core/tool-card-data";
import type { GroupableItem } from "@stoa/agent-core/tool-runs";
import type { TurnSummaryItem } from "@stoa/agent-core/transcript";
import { type Accessor, type Child, computed, For, onCleanup, Show, untrack } from "@stoa/view";
import type { Icon } from "@/ui/icon";
import { Summary, Wrench } from "@/ui/icons";
import { isNearEnd } from "../conversation/output-follow";
import { LoadingSpinner } from "../display/loading-spinner";
import { BottomSheet } from "../overlays/sheet";
import { disclosureHold } from "./disclosure";
import { type BadgeState, ExpandableBadge } from "./expandable-badge";
import { IndentRail } from "./indent-rail";
import { ReasoningRow, ToolCallRow } from "./tool-call";

/** A call inside an opened run scrolls its details past 200px. */
const CALL_DETAIL_HEIGHT = 200;
const RunLoader: Icon = ({ size }) => <LoadingSpinner size={size} />;

export interface ToolCallGroupProps {
  group: FoldedRun;
  expanded: boolean;
  onExpandedChange(groupId: string, expanded: boolean): void;
  cwd?: string;
  onOpenFilePath?(path: string): void;
}

/** One call of an opened run, drawn as the conversation draws it alone. */
function RunCall(props: Accessor<{ call: GroupableItem; outer: ToolCallGroupProps }>): Child {
  const kind = computed(() => props().call.kind);
  // Each kind's row is made untracked, so only a change of kind makes it anew.
  return () => {
    if (kind() === "thought")
      return untrack(() =>
        ReasoningRow(() => ({
          item: props().call as Extract<GroupableItem, { kind: "thought" }>,
          open: false,
          grouped: true,
          maxDetailHeight: CALL_DETAIL_HEIGHT,
        })),
      );
    return untrack(() =>
      ToolCallRow(() => {
        const { call, outer } = props();
        return {
          itemId: call.id,
          ...toolCallFacts(call as Extract<GroupableItem, { kind: "tool_call" }>, outer.cwd),
          onOpenFilePath: outer.onOpenFilePath,
          grouped: true,
          maxDetailHeight: CALL_DETAIL_HEIGHT,
        };
      }),
    );
  };
}

function RunCalls(
  props: Accessor<ToolCallGroupProps>,
  scroller: () => HTMLElement | undefined,
): Child {
  let last: string | undefined;
  let mounted = true;
  onCleanup(() => {
    mounted = false;
  });
  return (
    <For
      each={() => {
        const { calls, latest } = props().group.run;
        // Read the old extent as For reads its items, before it inserts the new call.
        if (latest.id !== last) {
          const box = scroller();
          if (last === undefined || (box && isNearEnd(box))) {
            queueMicrotask(() => {
              const current = scroller();
              if (mounted && current) current.scrollTop = current.scrollHeight;
            });
          }
          last = latest.id;
        }
        return calls;
      }}
      keyBy={(call) => call.id}
    >
      {(call) => RunCall(() => ({ call: call(), outer: props() }))}
    </For>
  );
}

/**
 * The calls of a run opened in place, behind the indent rail and scrolling inside 400px.
 */
function OpenedRun(props: Accessor<ToolCallGroupProps>): Child {
  let scroller: HTMLDivElement | undefined;
  return (
    <div
      ref={(box: HTMLDivElement) => {
        scroller = box;
      }}
      class="overflow-y-auto"
      style={{ maxHeight: "400px" }}
    >
      <div class="flex flex-col px-3 pt-1">
        <IndentRail>{RunCalls(props, () => scroller)}</IndentRail>
      </div>
    </div>
  );
}

/**
 * A run of tool calls folded into one row, named by what the calls did. It opens in place to the
 * calls behind an indent rail, or on a compact screen in a sheet titled the same.
 */
export function ToolCallGroupRow(props: Accessor<ToolCallGroupProps>): Child {
  const hold = disclosureHold();
  const label = computed(() => foldedRunLabel(props().group, props().cwd));
  const title = computed(() => {
    const { label: name, secondaryLabel, failureLabel } = label();
    return [name, secondaryLabel, failureLabel ? `· ${failureLabel}` : undefined]
      .filter(Boolean)
      .join(" ");
  });
  const expanded = computed(() => props().expanded);
  const loading = computed(() => Boolean(props().group.running));
  const badge = (): BadgeState => ({
    ...label(),
    icon: loading() ? RunLoader : Wrench,
    loading: loading(),
    expanded: false,
    interactive: true,
  });
  let sheetBody: HTMLElement | undefined;
  const setOpen = (open: boolean) => {
    const { group, onExpandedChange } = untrack(props);
    onExpandedChange(group.run.id, open);
  };
  const toggle = () => {
    const open = !expanded.peek();
    // A sheet moves nothing in the conversation; opening in place holds the row where it was.
    if (isNarrowWindow()) setOpen(open);
    else hold(() => setOpen(open));
  };
  return (
    <Show
      when={isNarrowWindow}
      fallback={
        <ExpandableBadge
          testID="tool-call-group"
          state={() => ({
            ...badge(),
            expanded: expanded(),
            hasDetails: true,
          })}
          onToggle={toggle}
          details={() => OpenedRun(props)}
          borderlessWhenExpanded
        />
      }
    >
      <ExpandableBadge testID="tool-call-group" state={badge} onToggle={toggle} />
      <BottomSheet
        open={expanded}
        onClose={() => setOpen(false)}
        title={title}
        titleLines={2}
        leading={<Wrench size={20} />}
        snapPoints={["60%", "95%"]}
        bodyRef={(box) => {
          sheetBody = box;
        }}
        bodyClass="px-3 py-2"
        testID="tool-call-group-sheet"
      >
        <Show when={expanded}>{() => RunCalls(props, () => sheetBody)}</Show>
      </BottomSheet>
    </Show>
  );
}

/** A finished turn's activity, opening in place on every screen to the turn's rows. */
export function TurnWorkRow(
  props: Accessor<{ turn: TurnSummaryItem; setExpanded(hostId: string, expanded: boolean): void }>,
): Child {
  const hold = disclosureHold();
  return (
    <ExpandableBadge
      testID="turn-summary"
      state={() => {
        const { turn } = props();
        return {
          icon: Summary,
          ...runSummaryLabel(turn.tools),
          expanded: turn.expanded,
          interactive: true,
        };
      }}
      borderlessWhenExpanded
      onToggle={() => {
        const { turn, setExpanded } = untrack(props);
        hold(() => setExpanded(turn.hostId, !turn.expanded));
      }}
    />
  );
}
