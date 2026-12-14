/**
 * The subagents an agent's Composer track lists, from the provider subagents the Host reported
 * (`subagents`): the parent's children, oldest first, without those archived from the track.
 */
import { agentText } from "@stoa/agent-core/agent-text";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import {
  providerSubagentKey,
  refreshProviderSubagents,
  subagentDescriptors,
  subagentsHiddenFromTrack,
} from "@stoa/agent-core/subagents";
import type { ProviderSubagentDescriptorPayload } from "@stoa/agent-protocol/pane-wire";
import { type Accessor, computed, effect } from "@stoa/view/reactive";
import equal from "fast-deep-equal";

type Descriptor = ProviderSubagentDescriptorPayload;

/** Whose subagents: an agent's, or under a subagent, the ones that subagent started. */
export interface SubagentParent {
  serverId: string;
  parentAgentId: string;
  providerParentSubagentId?: string;
}

/** A subagent as the track lists it, its title and facts in the App's words. */
export type SubagentRow = Pick<
  Descriptor,
  "id" | "parentAgentId" | "provider" | "status" | "description"
> & {
  title: string | null;
  subtitle: string | null;
  createdAt: Date;
};
export type ProviderSubagentRow = SubagentRow;

/** What the Host supports: subagents at all, and subagents a subagent started. */
export interface SubagentSupport {
  supported: boolean;
  nesting: boolean;
}

const byParentCache = new WeakMap<
  ReadonlyMap<string, Descriptor>,
  Map<string, [string, Descriptor][]>
>();

/** Each parent's subagents, keyed by the parent's key prefix, oldest first. */
function byParent(descriptors: ReadonlyMap<string, Descriptor>) {
  let parents = byParentCache.get(descriptors);
  if (!parents) {
    parents = new Map();
    for (const [key, descriptor] of descriptors) {
      const parent = key.slice(0, -descriptor.id.length || undefined);
      const siblings = parents.get(parent);
      if (siblings) siblings.push([key, descriptor]);
      else parents.set(parent, [[key, descriptor]]);
    }
    const started = (entry: [string, Descriptor]) => Date.parse(entry[1].createdAt);
    for (const list of parents.values()) list.sort((a, b) => started(a) - started(b));
    byParentCache.set(descriptors, parents);
  }
  return parents;
}

function rowOf(descriptor: Descriptor): SubagentRow {
  const { id, provider, parentAgentId, status, description, title, subtitle } = descriptor;
  return {
    id,
    provider,
    parentAgentId,
    status,
    description,
    title: descriptor.titleText ? agentText(descriptor.titleText, title ?? "", provider) : title,
    subtitle: descriptor.subtitleText
      ? agentText(descriptor.subtitleText, subtitle ?? "", provider)
      : (subtitle ?? null),
    createdAt: new Date(descriptor.createdAt),
  };
}

const none: SubagentRow[] = [];

/**
 * The track rows of `parent`. A Host that nests subagents lists under a subagent only the children
 * it started; one that does not lists nothing under a subagent.
 */
export function subagentRowsOf(
  known: { descriptors: ReadonlyMap<string, Descriptor>; hiddenFromTrack: ReadonlySet<string> },
  parent: SubagentParent,
  supported: boolean,
  nesting = false,
): SubagentRow[] {
  const under = parent.providerParentSubagentId ?? null;
  if (!supported || (under !== null && !nesting)) return none;
  const prefix = providerSubagentKey(parent.serverId, parent.parentAgentId, "");
  const listed: SubagentRow[] = [];
  for (const [key, descriptor] of byParent(known.descriptors).get(prefix) ?? []) {
    if (known.hiddenFromTrack.has(key)) continue;
    if (nesting && (descriptor.parentSubagentId ?? null) !== under) continue;
    listed.push(rowOf(descriptor));
  }
  return listed.length ? listed : none;
}

function support(model: PaneModel | null | undefined): SubagentSupport {
  const features = model?.features();
  return {
    supported: features?.providerSubagents === true,
    nesting: features?.providerSubagentNesting === true,
  };
}

/**
 * `parent`'s track rows for views, kept current; the list is asked of the Host whenever the Pane
 * connects to a Host that has subagents.
 */
export function subagentsForParent(
  model: PaneModel | null | undefined,
  parent: Accessor<SubagentParent>,
): Accessor<SubagentRow[]> {
  // Asked once for each Host connection and parent, however often the caller draws again.
  const request = computed(
    () => {
      const client = model?.client();
      if (!client || !support(model).supported) return null;
      const { serverId, parentAgentId } = parent();
      return { client, serverId, parentAgentId };
    },
    {
      equals: (a, b) =>
        a?.client === b?.client &&
        a?.serverId === b?.serverId &&
        a?.parentAgentId === b?.parentAgentId,
    },
  );
  effect(() => {
    const ask = request();
    if (ask)
      void refreshProviderSubagents(ask.client, ask.serverId, ask.parentAgentId).catch(
        () => undefined,
      );
  });
  return computed(
    () => {
      const { supported, nesting } = support(model);
      return subagentRowsOf(
        { descriptors: subagentDescriptors(), hiddenFromTrack: subagentsHiddenFromTrack() },
        parent(),
        supported,
        nesting,
      );
    },
    { equals: equal },
  );
}
