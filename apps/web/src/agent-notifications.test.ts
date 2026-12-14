import { expect, test, vi } from "vitest";
import { paneNotificationsMuted, setPaneNotifications } from "./agent-notifications";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";

function statusStore(initial?: AgentPaneStatus) {
  let state = initial;
  return {
    current: () => state,
    apply: (next: AgentPaneStatus) => {
      state = next;
    },
  };
}

test("paneNotificationsMuted reports whether only question notifications are enabled", () => {
  expect(paneNotificationsMuted(undefined)).toBe(false);
  expect(paneNotificationsMuted({ notifications: "all" })).toBe(false);
  expect(paneNotificationsMuted({ notifications: "questions" })).toBe(true);
});

test("setPaneNotifications applies immediately on an idle Pane and settles with the Server", async () => {
  const pane = statusStore();
  let resolve!: (status: AgentPaneStatus) => void;
  const send = vi.fn(
    () =>
      new Promise<AgentPaneStatus>((next) => {
        resolve = next;
      }),
  );

  setPaneNotifications({
    paneId: "p1",
    notifications: "questions",
    current: pane.current,
    apply: pane.apply,
    send,
  });

  expect(pane.current()).toEqual({
    paneId: "p1",
    state: "idle",
    pendingQuestion: false,
    read: false,
    notifications: "questions",
  });
  expect(send).toHaveBeenCalledWith("p1", "questions");

  resolve({
    paneId: "p1",
    state: "running",
    pendingQuestion: false,
    read: false,
    notifications: "questions",
  });
  await Promise.resolve();
  expect(pane.current()?.state).toBe("running");
  expect(pane.current()?.notifications).toBe("questions");
});

test("a failed update restores the prior notification mode without reverting a concurrent turn", async () => {
  const pane = statusStore({
    paneId: "p1",
    state: "idle",
    pendingQuestion: false,
    read: false,
    notifications: "all",
  });
  let reject!: (error: Error) => void;
  const send = vi.fn(
    () =>
      new Promise<AgentPaneStatus>((_, fail) => {
        reject = fail;
      }),
  );

  setPaneNotifications({
    paneId: "p1",
    notifications: "questions",
    current: pane.current,
    apply: pane.apply,
    send,
  });
  expect(pane.current()?.notifications).toBe("questions");

  // Another turn started while the request was in flight.
  pane.apply({
    paneId: "p1",
    state: "running",
    pendingQuestion: false,
    read: false,
    notifications: "questions",
  });

  reject(new Error("offline"));
  await Promise.resolve();
  await Promise.resolve();
  expect(pane.current()?.state).toBe("running");
  expect(pane.current()?.notifications).toBe("all");
});

test("a late HTTP response does not overwrite a newer WebSocket turn state", async () => {
  const pane = statusStore({
    paneId: "p1",
    state: "idle",
    pendingQuestion: false,
    read: false,
    notifications: "all",
  });
  let resolve!: (status: AgentPaneStatus) => void;
  const send = vi.fn(
    () =>
      new Promise<AgentPaneStatus>((next) => {
        resolve = next;
      }),
  );

  setPaneNotifications({
    paneId: "p1",
    notifications: "questions",
    current: pane.current,
    apply: pane.apply,
    send,
  });

  // A newer WebSocket update arrives before the HTTP toggle response settles.
  pane.apply({
    paneId: "p1",
    state: "running",
    pendingQuestion: true,
    read: false,
    notifications: "questions",
  });

  resolve({
    paneId: "p1",
    state: "idle",
    pendingQuestion: false,
    read: false,
    notifications: "questions",
  });
  await Promise.resolve();
  expect(pane.current()).toEqual({
    paneId: "p1",
    state: "running",
    pendingQuestion: true,
    read: false,
    notifications: "questions",
  });
});
