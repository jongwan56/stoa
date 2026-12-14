/**
 * The shell's context for mutation activity and Tab retention.
 */
import { createContext, effect, onCleanup, readContext } from "@stoa/view";
import type { MutationCommand } from "@/generated/v3-mutation.schema";

/** The mutations in flight, as the workspace shell reports them to the views inside it. */
export interface MutationActivity {
  busy(scope: string): boolean;
  pending(command: MutationCommand): boolean;
  reload(): Promise<unknown>;
  ensurePane(paneId: string): Promise<void>;
  /** Whether this window shows an Agent Pane (a Root Agent or a subagent's) with that ID. */
  hasAgentPane?(paneId: string): boolean;
  /** Counts changes to what `busy` and `pending` answer; reading it subscribes a view to them. */
  version?(): number;
}

const idleMutations: MutationActivity = {
  busy: () => false,
  pending: () => false,
  reload: async () => undefined,
  ensurePane: async () => {},
};

export const MutationActivityContext = createContext<MutationActivity>(idleMutations, "mutations");

export function mutationActivity(): MutationActivity {
  return readContext(MutationActivityContext);
}

/** Reports that a Pane has client work in flight, keeping its inactive Tab mounted. */
export const TabRetentionContext = createContext<((paneId: string, busy: boolean) => void) | null>(
  null,
  "tab-retention",
);

/**
 * Keeps an inactive Tab mounted while its Pane has client work in flight: reports `busy` for the
 * Pane while the current scope lives.
 */
export function tabRetention(paneId: string, busy: () => boolean): void {
  const report = readContext(TabRetentionContext);
  if (!report) return;
  effect(() => {
    const isBusy = busy();
    report(paneId, isBusy);
    onCleanup(() => report(paneId, false));
  });
}
