import type { ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import { signal } from "@stoa/view/reactive";

/** A provider's SVG mark, by provider, as one Host reported them. */
type HostMarks = ReadonlyMap<string, string>;

const reported = signal<ReadonlyMap<string, HostMarks>>(new Map());

/** The marks each Host reported for its providers; read in a view, they are followed. */
export function providerSnapshotIcons(): ReadonlyMap<string, HostMarks> {
  return reported();
}

function sameMarks(a: HostMarks | undefined, b: HostMarks): boolean {
  if ((a?.size ?? 0) !== b.size) return false;
  for (const [provider, svg] of b) if (a?.get(provider) !== svg) return false;
  return true;
}

function setHostMarks(serverId: string, marks: HostMarks) {
  const hosts = reported.peek();
  if (sameMarks(hosts.get(serverId), marks)) return;
  const next = new Map(hosts);
  if (marks.size) next.set(serverId, marks);
  else next.delete(serverId);
  reported.set(next);
}

/** Keeps the marks a Host reported in its provider list, in place of the ones it reported before. */
export function replaceProviderSnapshotIcons(
  serverId: string,
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "iconSvg">[],
) {
  const marks = new Map<string, string>();
  for (const { provider, iconSvg } of entries) if (iconSvg) marks.set(provider, iconSvg);
  setHostMarks(serverId, marks);
}

export function clearProviderSnapshotIcons(serverId: string) {
  setHostMarks(serverId, new Map());
}
