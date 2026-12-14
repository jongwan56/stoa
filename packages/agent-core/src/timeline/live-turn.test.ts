import {
  followTurn,
  type LiveTurn,
  NO_TURN,
  type TurnChange,
  turnView,
} from "@stoa/agent-core/live-turn";
import { expect, test } from "vitest";

const review = { turnId: "native-turn", startedAt: new Date(3_250) };
const after = (...changes: TurnChange[]): LiveTurn => changes.reduce(followTurn, NO_TURN);

test("the end of an earlier turn arriving late leaves the running turn alone", () => {
  const running = after({ kind: "started", turn: review });
  expect(followTurn(running, { kind: "ended", turnId: "finished-earlier" })).toBe(running);
  expect(followTurn(running, { kind: "ended", turnId: review.turnId })).toEqual(NO_TURN);
  // A Host that gives turns no ID ends whichever turn runs.
  expect(followTurn(running, { kind: "ended", turnId: null })).toEqual(NO_TURN);
  expect(followTurn(running, { kind: "reported", current: null })).toEqual(NO_TURN);
});

test("a Host's report shows a turn the Pane did not see start", () => {
  const reported = after({ kind: "reported", current: review });
  expect(turnView(reported, false)).toEqual({ ...review, running: true, stopping: false });
  expect(turnView(NO_TURN, false)).toEqual({
    running: false,
    stopping: false,
    turnId: null,
    startedAt: null,
  });
});

test("the same turn reported again keeps the start the Pane already had", () => {
  const started = after({ kind: "started", turn: review });
  const again = followTurn(started, { kind: "reported", current: { ...review, startedAt: null } });
  expect(again.current).toEqual(review);
  const next = { turnId: "next-turn", startedAt: new Date(9_000) };
  expect(followTurn(started, { kind: "reported", current: next }).current).toEqual(next);
});

test("a stop pressed before the turn opens stays shown until the Host answers that press", () => {
  const pressed = after(
    { kind: "stop-asked", request: 13 },
    { kind: "stop-asked", request: 14 },
    { kind: "started", turn: review },
  );
  expect(pressed).toEqual({ current: review, stopRequest: 14 });
  expect(followTurn(pressed, { kind: "stop-asked", request: 14 })).toBe(pressed);
  expect(followTurn(pressed, { kind: "stop-answered", request: 13 })).toBe(pressed);
  expect(followTurn(pressed, { kind: "reported", current: review }).stopRequest).toBe(14);
  const answered = followTurn(pressed, { kind: "stop-answered", request: 14 });
  expect(turnView(answered, false)).toEqual({ ...review, running: true, stopping: false });
});

test("a stop meant for one turn does not carry over to the next", () => {
  const pressed = after({ kind: "started", turn: review }, { kind: "stop-asked", request: 3 });
  const next = { turnId: "next-turn", startedAt: null };
  expect(followTurn(pressed, { kind: "started", turn: next }).stopRequest).toBeNull();
  expect(followTurn(pressed, { kind: "ended", turnId: review.turnId }).stopRequest).toBeNull();
});

test("a prompt on its way shows a running turn before the Host gives it a start", () => {
  expect(turnView(NO_TURN, true)).toEqual({
    running: true,
    stopping: false,
    turnId: null,
    startedAt: null,
  });
});
