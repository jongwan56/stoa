import { describe, expect, it } from "vitest";
import {
  canSetOutcomeHandled,
  canSetOutcomeRead,
  setOutcomeHandled,
  setOutcomeRead,
} from "./agent-outcome";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";

const completed: AgentPaneStatus = {
  paneId: "p",
  state: "completed",
  completionKey: "t1",
  read: false,
};

function store(initial: AgentPaneStatus) {
  let status = initial;
  return {
    current: () => status,
    apply: (next: AgentPaneStatus) => {
      status = next;
    },
    replace: (next: AgentPaneStatus) => {
      status = next;
    },
  };
}

describe("marking a completion handled", () => {
  it("applies to the completion, failure or interruption a Pane shows", () => {
    expect(canSetOutcomeHandled(completed)).toBe(true);
    expect(canSetOutcomeHandled({ ...completed, state: "failed" })).toBe(true);
    expect(canSetOutcomeHandled({ ...completed, state: "interrupted" })).toBe(true);
    expect(canSetOutcomeHandled({ ...completed, completionKey: undefined })).toBe(false);
    expect(canSetOutcomeHandled({ ...completed, state: "running" })).toBe(false);
    expect(canSetOutcomeHandled(undefined)).toBe(false);
  });

  it("shows the change at once, reading an unseen one, and settles with the answer", async () => {
    const pane = store(completed);
    let answer: (status: AgentPaneStatus) => void = () => {};
    const sent: unknown[] = [];
    setOutcomeHandled({
      paneId: "p",
      handled: true,
      current: pane.current,
      apply: pane.apply,
      send: (...args) => {
        sent.push(args);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    expect(pane.current()).toMatchObject({ read: true, handled: true });
    expect(sent).toEqual([["p", "t1", true]]);
    answer({ ...completed, read: true, handled: true, backgroundTasks: [] });
    await Promise.resolve();
    expect(pane.current().backgroundTasks).toEqual([]);
  });

  it("returns to the status from before when the Server refuses", async () => {
    const pane = store({ ...completed, read: true });
    let refuse: () => void = () => {};
    setOutcomeHandled({
      paneId: "p",
      handled: true,
      current: pane.current,
      apply: pane.apply,
      send: () =>
        new Promise((_, reject) => {
          refuse = () => reject(new Error("409"));
        }),
    });
    expect(pane.current().handled).toBe(true);
    refuse();
    await new Promise((resolve) => setTimeout(resolve));
    expect(pane.current()).toEqual({ ...completed, read: true });
  });

  it("leaves a status alone once it moved on to another completion", async () => {
    const pane = store({ ...completed, read: true });
    let refuse: () => void = () => {};
    setOutcomeHandled({
      paneId: "p",
      handled: true,
      current: pane.current,
      apply: pane.apply,
      send: () =>
        new Promise((_, reject) => {
          refuse = () => reject(new Error("409"));
        }),
    });
    const next = { ...completed, completionKey: "t2" };
    pane.replace(next);
    refuse();
    await new Promise((resolve) => setTimeout(resolve));
    expect(pane.current()).toBe(next);
  });

  it("takes a handled completion back without unreading it", () => {
    const pane = store({ ...completed, read: true, handled: true });
    setOutcomeHandled({ paneId: "p", handled: false, current: pane.current, apply: pane.apply });
    expect(pane.current()).toMatchObject({ read: true, handled: false });
  });
});

describe("marking a completion read or unread", () => {
  it("applies to outcomes with a completion key", () => {
    expect(canSetOutcomeRead(completed)).toBe(true);
    expect(canSetOutcomeRead({ ...completed, state: "failed" })).toBe(true);
    expect(canSetOutcomeRead({ ...completed, state: "interrupted" })).toBe(true);
    expect(canSetOutcomeRead({ ...completed, completionKey: undefined })).toBe(false);
    expect(canSetOutcomeRead({ ...completed, state: "running" })).toBe(false);
    expect(canSetOutcomeRead(undefined)).toBe(false);
  });

  it("marks read optimistically, clears notificationCursor, and settles with the Server answer", async () => {
    const pane = store({ ...completed, notificationCursor: 12 });
    let answer: (status: AgentPaneStatus) => void = () => {};
    const sent: unknown[] = [];
    setOutcomeRead({
      paneId: "p",
      read: true,
      current: pane.current,
      apply: pane.apply,
      send: (...args) => {
        sent.push(args);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    expect(pane.current()).toMatchObject({ read: true, notificationCursor: null });
    expect(sent).toEqual([["p", "t1", true]]);
    answer({ ...completed, read: true, notificationCursor: null });
    await Promise.resolve();
    expect(pane.current().read).toBe(true);
  });

  it("marks unread optimistically, clears handled, and reverts when the Server refuses", async () => {
    const before = { ...completed, read: true, handled: true };
    const pane = store(before);
    let refuse: () => void = () => {};
    setOutcomeRead({
      paneId: "p",
      read: false,
      current: pane.current,
      apply: pane.apply,
      send: () =>
        new Promise((_, reject) => {
          refuse = () => reject(new Error("409"));
        }),
    });
    expect(pane.current()).toMatchObject({ read: false, handled: false });
    refuse();
    await new Promise((resolve) => setTimeout(resolve));
    expect(pane.current()).toEqual(before);
  });
});
