import { text } from "@stoa/agent-core/i18n/text";
import type { SubagentRow } from "@stoa/agent-core/subagents/select";
import {
  finishedCount,
  subagentLine,
  subagentPill,
} from "@stoa/agent-core/subagents/track-presentation";
import { type Accessor, type Child, computed, For, Show, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Archive } from "@/ui/icons";
import { StatusIcon } from "../display/status-icon";
import { HostProviderMark } from "../icons/provider-icon";
import {
  ComposerTrackActions,
  ComposerTrackBar,
  ComposerTrackPill,
  ComposerTrackRow,
  StoppableTrackRow,
} from "./track-bar";

export interface SubagentsTrackInput {
  serverId: string;
  rows: Accessor<readonly SubagentRow[]>;
  onOpenProviderSubagent(parentAgentId: string, subagentId: string): void;
  onArchiveFinished?(): void;
  /** Stops a subagent, where the agent does that. */
  onStop?: Accessor<((id: string) => Promise<void>) | undefined>;
}

/** The glyphs of a subagent's row. */
const ROW_ICON = 14;

/**
 * The agent's subagents as a pill naming what is running and what failed, whose panel lists each
 * subagent (its provider mark and state, its task and the provider's facts) under the action that
 * archives the finished ones. A row opens that subagent's conversation. Nothing while there is none.
 */
export function SubagentsTrack(props: SubagentsTrackInput): Child {
  const pill = computed(() => subagentPill(props.rows()));
  const archivable = computed(
    () => Boolean(props.onArchiveFinished) && finishedCount(props.rows()) > 0,
  );
  return (
    <Show when={() => props.rows().length > 0}>
      <ComposerTrackPill
        testID="subagents-track-header"
        segments={() => pill().segments}
        accessibilityLabel={() => pill().label}
        panelTitle={text("subagents.title")}
      >
        <Show when={archivable}>
          <ComposerTrackActions>
            <ArchiveFinished onPress={() => props.onArchiveFinished?.()} />
          </ComposerTrackActions>
        </Show>
        <For each={props.rows} keyBy={(row) => row.id}>
          {(row) => (
            <SubagentTrackRow
              row={row}
              serverId={props.serverId}
              open={props.onOpenProviderSubagent}
              onStop={props.onStop}
            />
          )}
        </For>
      </ComposerTrackPill>
    </Show>
  );
}

/** Archives the finished subagents; the panel stays open after it. */
function ArchiveFinished(props: { onPress: () => void }): Child {
  const label = text("subagents.archiveFinishedAction");
  return (
    <ComposerTrackRow
      accessibilityLabel={label}
      testID="subagents-track-archive-finished"
      closeOnSelect={false}
      onPress={props.onPress}
    >
      {({ active }) => [
        <Archive
          size={ROW_ICON}
          class={() => cn("shrink-0", active() ? "text-foreground" : "text-muted-foreground")}
        />,
        <span class="min-w-0 flex-auto truncate text-ui text-foreground">{label}</span>,
      ]}
    </ComposerTrackRow>
  );
}

function SubagentTrackRow(props: {
  row: Accessor<SubagentRow>;
  serverId: string;
  open(parentAgentId: string, subagentId: string): void;
  onStop?: Accessor<((id: string) => Promise<void>) | undefined>;
}): Child {
  const line = computed(() => subagentLine(props.row()));
  const label = computed(() => line().label || text("common.states.loading"));
  const provider = computed(() => props.row().provider);
  return (
    <StoppableTrackRow
      stopLabel={() => text("subagents.stop", { task: label() })}
      stopTestID={`subagents-track-stop-${untrack(props.row).id}`}
      onStop={() => {
        const stop = props.row().status === "running" ? props.onStop?.() : undefined;
        return stop && (() => stop(untrack(props.row).id));
      }}
    >
      <ComposerTrackRow
        accessibilityLabel={label}
        testID={`subagents-track-row-${props.row().id}`}
        onPress={() => {
          const { parentAgentId, id } = props.row();
          props.open(parentAgentId, id);
        }}
      >
        {({ active }) => [
          // The running ring is cut out of the row's fill, which deepens while the row is active.
          () => (
            <StatusIcon
              state={line().bucket}
              size={ROW_ICON}
              backdrop={active() ? "selected" : "field"}
            >
              <HostProviderMark
                provider={provider()}
                serverId={props.serverId}
                size={ROW_ICON}
                color="var(--muted-foreground)"
              />
            </StatusIcon>
          ),
          // Title over facts, so a long task keeps the row's width and neither cuts the other short.
          <span class="flex min-w-0 flex-auto flex-col">
            <span class="truncate text-ui text-foreground">{label}</span>
            <Show when={() => line().facts}>
              {(facts) => (
                <span
                  data-testid={`subagents-track-row-facts-${props.row().id}`}
                  class="truncate text-caption text-muted-foreground"
                >
                  {facts}
                </span>
              )}
            </Show>
          </span>,
        ]}
      </ComposerTrackRow>
    </StoppableTrackRow>
  );
}

/** A subagent's own subagents, in the track below its read-only conversation. */
export function SubagentTrackBar(
  props: Accessor<Omit<SubagentsTrackInput, "rows"> & { rows: readonly SubagentRow[] }>,
): Child {
  const { serverId } = props();
  const content = computed(() => {
    const rows = props().rows;
    return rows.length ? rows : null;
  });
  return (
    <ComposerTrackBar content={content}>
      {(rows) => (
        <SubagentsTrack
          serverId={serverId}
          rows={rows}
          onOpenProviderSubagent={(parent, id) => props().onOpenProviderSubagent(parent, id)}
        />
      )}
    </ComposerTrackBar>
  );
}
