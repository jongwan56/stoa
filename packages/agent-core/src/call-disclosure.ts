import { type Accessor, computed, type Signal, signal } from "@stoa/view/reactive";

/** Which folded runs of tool calls the conversation shows open. */
export interface OpenRuns {
  has(runId: string): boolean;
}

/**
 * What a conversation remembers of the tool calls its reader opened and closed, and of the folded
 * runs of calls they unfolded. It lives as long as the conversation of one agent.
 */
export interface CallDisclosure {
  /** Whether the call shows its details: as last set, or `initially` if nobody has set it. */
  isOpen(callId: string, initially: boolean): boolean;
  /**
   * Opens or closes a call. A call that stands alone takes its run along, without redrawing the
   * conversation: when the agent's next call folds the two into a run, that run opens as the call
   * was.
   */
  setOpen(callId: string, open: boolean, alone: boolean): void;
  /** The runs shown open; a new value each time a run is opened or closed. */
  openRuns: Accessor<OpenRuns>;
  setRunOpen(runId: string, open: boolean): void;
}

export function createCallDisclosure(): CallDisclosure {
  const calls = new Map<string, Signal<boolean | undefined>>();
  const runs = new Set<string>();
  const runsChanged = signal(0);
  const callState = (id: string) => {
    let state = calls.get(id);
    if (!state) {
      state = signal<boolean | undefined>(undefined);
      calls.set(id, state);
    }
    return state;
  };
  const mark = (id: string, open: boolean) => (open ? runs.add(id) : runs.delete(id));

  return {
    isOpen: (callId, initially) => callState(callId)() ?? initially,
    setOpen(callId, open, alone) {
      if (alone) mark(callId, open);
      callState(callId).set(open);
    },
    openRuns: computed(() => {
      runsChanged();
      return { has: (runId) => runs.has(runId) };
    }),
    setRunOpen(runId, open) {
      mark(runId, open);
      runsChanged.update((count) => count + 1);
    },
  };
}
