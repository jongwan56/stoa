import { validateMutationRequest } from "./generated/protocol-validators";
import type { MutationRequest } from "./generated/v3-mutation.schema";

const KEY = "stoa:pending-mutations:v1";

export type PendingMutation = MutationRequest & {
  targetDaemonId?: string;
  /** When a busy Server said this delivery may come back (epoch milliseconds), kept with it so
   * every window and a reloaded page wait as well. Never sent. */
  notBefore?: number;
};

export function pendingMutations(): PendingMutation[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((request): request is PendingMutation => validateMutationRequest(request))
      : [];
  } catch {
    return [];
  }
}

export function rememberMutation(request: PendingMutation) {
  const pending = pendingMutations().filter(
    (candidate) => candidate.mutationId !== request.mutationId,
  );
  pending.push(request);
  write(pending);
}

/** Holds the delivery back until `notBefore`, as a busy Server's `Retry-After` asked. */
export function deferMutation(mutationId: string, notBefore: number) {
  write(
    pendingMutations().map((request) =>
      request.mutationId === mutationId ? { ...request, notBefore } : request,
    ),
  );
}

/** The hold on the delivery ended and it is being tried: it no longer names a time. */
export function releaseMutation(mutationId: string) {
  write(
    pendingMutations().map((request) => {
      if (request.mutationId !== mutationId) return request;
      const { notBefore: _, ...released } = request;
      return released;
    }),
  );
}

export function clearMutationOutbox() {
  write([]);
}

export function forgetMutation(mutationId: string) {
  write(pendingMutations().filter((request) => request.mutationId !== mutationId));
}

function write(pending: PendingMutation[]) {
  try {
    if (pending.length) localStorage.setItem(KEY, JSON.stringify(pending.slice(-100)));
    else localStorage.removeItem(KEY);
  } catch {
    // The request can still proceed when client-local storage is unavailable.
  }
}

export const MUTATION_OUTBOX_KEY = KEY;
