/**
 * A subagent's Pane: its conversation, read-only, as the parent's Host reports it, with the facts
 * line above, its own subagents' track and the callout back to the parent below. Older pages are
 * read on demand. A Host that does not report subagents' conversations says so instead.
 */

import { agentText } from "@stoa/agent-core/agent-text";
import type { AgentScreenAgent } from "@stoa/agent-core/conversation-state";
import { text } from "@stoa/agent-core/i18n/text";
import { HISTORY_PAGE_ROWS } from "@stoa/agent-core/native-history-plan";
import type { PendingPermission } from "@stoa/agent-core/pane-model";
import {
  loadOlderProviderSubagentTimeline,
  observeProviderSubagentTimeline,
  providerSubagentKey,
  providerSubagentLifecycleStatus,
  refreshProviderSubagents,
  subagentDescriptor,
  subagentHistory,
} from "@stoa/agent-core/subagents";
import { subagentsForParent } from "@stoa/agent-core/subagents/select";
import type { StreamItem } from "@stoa/agent-core/transcript";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { ParentAgentCallout } from "../callouts/parent-agent";
import { Conversation, type ConversationPages } from "../conversation/view";
import { SubagentTrackBar } from "../tracks/subagents";
import { type PaneScope, paneScope } from "./pane-context";
import { PaneSubtitle } from "./pane-subtitle";

const noPrompts = new Map<string, PendingPermission>();
const blank: StreamItem[] = [];
const viewClass = "relative z-0 flex min-h-0 min-w-0 flex-1 flex-col";

/** The subagent `subagentId` of `parentAgentId` as its Pane shows it, followed from its Host. */
function childTranscript(pane: PaneScope, parentAgentId: string, subagentId: string) {
  const { model, serverId } = pane;
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  const descriptor = computed(() => subagentDescriptor(key));
  const timeline = computed(() => subagentHistory(key));
  const parent = computed(() => model.agent(parentAgentId));
  const capabilitiesKnown = computed(() => Boolean(model.features()));
  const supported = computed(() => model.features()?.projectedSubagentTimeline === true);
  const client = computed(() => (supported() ? model.client() : null));

  effect(() => {
    const current = client();
    if (current)
      void untrack(() =>
        refreshProviderSubagents(current, serverId, parentAgentId).catch(() => undefined),
      );
  });
  effect(() => {
    const current = client();
    if (!current) return;
    onCleanup(
      untrack(() =>
        observeProviderSubagentTimeline({
          serverId,
          client: current,
          parentAgentId,
          subagentId,
          limit: HISTORY_PAGE_ROWS,
          reportError(error) {
            console.error("[ProviderSubagentTimeline] Failed to refresh child history", {
              error,
              serverId,
              parentAgentId,
              subagentId,
            });
          },
        }),
      ),
    );
  });

  // One older page at a time.
  const fetching = signal(false);
  const loadOlder = async (): Promise<boolean> => {
    const current = untrack(client);
    const history = untrack(timeline);
    if (!current || untrack(fetching) || !history?.hasOlder || !history.epoch) return false;
    fetching.set(true);
    try {
      return await loadOlderProviderSubagentTimeline({
        serverId,
        client: current,
        parentAgentId,
        subagentId,
        limit: HISTORY_PAGE_ROWS,
      });
    } catch {
      return false;
    } finally {
      fetching.set(false);
    }
  };
  const pages = computed<ConversationPages>(
    () => {
      const history = timeline();
      const cursor = history?.cursor?.startSeq;
      return {
        hasOlder: history?.hasOlder === true,
        isLoadingOlder: fetching(),
        progressKey: history?.epoch && cursor != null ? `${history.epoch}:${cursor}` : null,
        onLoadOlder: loadOlder,
      };
    },
    {
      equals: (a, b) =>
        a.hasOlder === b.hasOlder &&
        a.isLoadingOlder === b.isLoadingOlder &&
        a.progressKey === b.progressKey,
    },
  );

  const identity = `provider:${encodeURIComponent(parentAgentId)}:${encodeURIComponent(subagentId)}`;
  const agent = computed<AgentScreenAgent>(
    () => {
      const child = descriptor();
      const known = parent();
      return {
        serverId,
        id: identity,
        provider: child?.provider ?? known?.provider,
        status: child ? providerSubagentLifecycleStatus(child.status) : "initializing",
        cwd: child?.cwd ?? known?.cwd ?? "",
        workspaceId: known?.workspaceId,
        projectPlacement: known?.projectPlacement,
      };
    },
    {
      equals: (a, b) =>
        a.provider === b.provider &&
        a.status === b.status &&
        a.cwd === b.cwd &&
        a.workspaceId === b.workspaceId &&
        a.projectPlacement === b.projectPlacement,
    },
  );
  const subtitle = computed(() => {
    const child = descriptor();
    return child?.subtitleText
      ? agentText(child.subtitleText, child.subtitle ?? "", child.provider).trim()
      : child?.subtitle?.trim();
  });
  const alive = computed(() => descriptor()?.status === "running");
  const turn = computed(() => ({
    running: alive(),
    stopping: false,
    startedAt: null,
    turnId: null,
  }));
  return {
    agent,
    pages,
    subtitle,
    turn,
    timeline,
    unavailable: computed(() => capabilitiesKnown() && !supported()),
  };
}

export function ProviderSubagentPanel(): Child {
  const pane = paneScope();
  const target = pane.target();
  if (target.kind !== "provider_subagent")
    throw new Error("ProviderSubagentPanel requires provider target");
  const { model, serverId } = pane;
  const { parentAgentId, subagentId } = target;
  const child = childTranscript(pane, parentAgentId, subagentId);
  const children = subagentsForParent(model, () => ({
    serverId,
    parentAgentId,
    providerParentSubagentId: subagentId,
  }));
  const openChild = (parent: string, id: string) =>
    pane.openTab({ kind: "provider_subagent", parentAgentId: parent, subagentId: id });

  const tracks = SubagentTrackBar(() => ({
    rows: children(),
    serverId,
    onOpenProviderSubagent: openChild,
  }));
  return (
    <Show
      when={() => !child.unavailable()}
      fallback={
        <div
          class={`${viewClass} items-center justify-center p-6`}
          data-testid="provider-subagent-panel-unsupported"
        >
          <p class="text-center text-ui text-muted-foreground">
            {text("message.actions.forkUnavailable")}
          </p>
        </div>
      }
    >
      {(_supported: Accessor<boolean>) => (
        <div class={viewClass} data-testid="provider-subagent-panel">
          <Show when={child.subtitle}>
            {(line: Accessor<string>) => (
              <PaneSubtitle text={line} testID="provider-subagent-pane-subtitle" />
            )}
          </Show>
          <div class={viewClass}>
            {Conversation(() => {
              const timeline = child.timeline();
              return {
                agentId: child.agent().id,
                serverId,
                agent: child.agent(),
                rows: timeline?.tail ?? blank,
                streaming: timeline?.head ?? blank,
                turn: child.turn(),
                prompts: noPrompts,
                synced: true,
                readOnly: true,
                openFile: pane.openFileInWorkspace,
                olderPages: child.pages(),
                tracks,
                pane: {
                  model,
                  sheet: pane.host === "sheet",
                  toast: pane.toast,
                  commands: null,
                  shown: pane.shown(),
                  interactive: pane.interactive(),
                },
              };
            })}
          </div>
          <ParentAgentCallout model={model} serverId={serverId} parentAgentId={parentAgentId} />
        </div>
      )}
    </Show>
  );
}
