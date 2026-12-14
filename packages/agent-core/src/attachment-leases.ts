/**
 * Leases on kept attachment bytes, taken while something shows them (a preview of an answer's
 * image), so a sweep spares bytes no draft refers to but a preview still shows.
 */

/** The live leases of each leased attachment id. */
const leases = new Map<string, Set<symbol>>();

/** Leases the bytes of `id` and gives the release, which only the first call acts on. */
export function leaseAttachment(id: string): () => void {
  const lease = Symbol(id);
  const held = leases.get(id) ?? new Set<symbol>();
  held.add(lease);
  leases.set(id, held);
  return () => {
    const live = leases.get(id);
    if (live?.delete(lease) && live.size === 0) leases.delete(id);
  };
}

/** The ids with a live lease. */
export function leasedAttachmentIds(): ReadonlySet<string> {
  return new Set(leases.keys());
}
