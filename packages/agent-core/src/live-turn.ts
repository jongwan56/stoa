/**
 * The agent's turn as a Pane follows it. The Host's reports and the turn events it streams start
 * and end the turn; a stop the user pressed stays shown until the Host answers that very request,
 * even when the turn it stops opens after the press.
 */

/** A turn the agent runs: its ID, when the agent gives turns one, and its start, when known. */
export interface TurnMark {
  turnId: string | null;
  startedAt: Date | null;
}

/** The turn running, if one is, and the number of the stop request the Host has not answered. */
export interface LiveTurn {
  current: TurnMark | null;
  stopRequest: number | null;
}

/** No turn running and no stop asked for. */
export const NO_TURN: LiveTurn = { current: null, stopRequest: null };

/** Something that moves the turn. */
export type TurnChange =
  /** The Host's report: the turn it runs, or none. */
  | { kind: "reported"; current: TurnMark | null }
  /** A turn started event. */
  | { kind: "started"; turn: TurnMark }
  /** A turn ended event, however the turn ended. */
  | { kind: "ended"; turnId: string | null }
  /** The user pressed stop; `request` numbers the press. */
  | { kind: "stop-asked"; request: number }
  /** The Host answered the stop request `request`. */
  | { kind: "stop-answered"; request: number };

/**
 * `turn` running from now on. The same turn again keeps its start time and its pending stop; a
 * different one drops a stop meant for the turn it replaces.
 */
function running(live: LiveTurn, turn: TurnMark): LiveTurn {
  const was = live.current;
  if (was && was.turnId === turn.turnId) {
    if (was.startedAt !== null || turn.startedAt === null) return live;
    return {
      ...live,
      current: { turnId: turn.turnId, startedAt: turn.startedAt },
    };
  }
  return { current: { ...turn }, stopRequest: was ? null : live.stopRequest };
}

/** The turn after `change`. */
export function followTurn(live: LiveTurn, change: TurnChange): LiveTurn {
  switch (change.kind) {
    case "reported":
      return change.current ? running(live, change.current) : NO_TURN;
    case "started":
      return running(live, change.turn);
    case "ended": {
      // An end that names another turn than the one running is late news of an earlier turn.
      const runningId = live.current?.turnId ?? null;
      const late = runningId !== null && change.turnId !== null && change.turnId !== runningId;
      return late ? live : NO_TURN;
    }
    case "stop-asked":
      return live.stopRequest === change.request ? live : { ...live, stopRequest: change.request };
    case "stop-answered":
      return live.stopRequest === change.request ? { ...live, stopRequest: null } : live;
  }
}

/** What the Pane shows of the turn. */
export interface TurnView {
  /** A turn runs, or a prompt is on its way to start one. */
  running: boolean;
  /** The user asked the turn to stop and the Host has not answered yet. */
  stopping: boolean;
  turnId: string | null;
  startedAt: Date | null;
}

/** What the Pane shows of `live`; `sending` counts a prompt on its way as a running turn. */
export function turnView(live: LiveTurn, sending: boolean): TurnView {
  return {
    running: live.current !== null || sending,
    stopping: live.stopRequest !== null,
    turnId: live.current?.turnId ?? null,
    startedAt: live.current?.startedAt ?? null,
  };
}
