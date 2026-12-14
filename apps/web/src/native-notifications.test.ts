// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: "macos",
  systemIdleMs: 1_000 as number | null,
  permission: "granted",
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  listen: vi.fn(async (_name: string, _listener: unknown) => vi.fn()),
  presence: vi.fn(async () => undefined),
  telemetry: vi.fn(),
  androidStart: vi.fn(() => vi.fn()),
  androidRevoke: vi.fn(async () => {}),
  deepLink: vi.fn(),
  openNotice: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("./api", () => ({ api: { desktopPresence: mocks.presence } }));
vi.mock("./e2e/runtime", () => ({ openSealedHostValue: mocks.openNotice }));
vi.mock("./native-push", () => ({
  startAndroidPush: mocks.androidStart,
  revokeAndroidPush: mocks.androidRevoke,
}));
vi.mock("./telemetry", () => ({ recordTelemetry: mocks.telemetry }));
vi.mock("./native-bridge", () => ({
  nativeEnvironment: async () =>
    mocks.platform === "web"
      ? null
      : {
          platform: mocks.platform,
          capabilities:
            mocks.platform === "android"
              ? ["pushV1"]
              : [
                  "notificationV1",
                  "questionNotificationV1",
                  "errorNotificationV1",
                  "notificationDismissV1",
                  "systemActivityV1",
                ],
        },
  publishDeepLink: mocks.deepLink,
}));

class Feed {
  static instances: Feed[] = [];
  static get(index: number) {
    const feed = Feed.instances[index];
    if (!feed) throw new Error("Expected notification feed");
    return feed;
  }
  handlers = new Map<string, (event: unknown) => void>();
  readyState = 0;
  closed = false;
  onerror?: () => void;
  constructor(public url: string) {
    Feed.instances.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.handlers.set(type, listener);
  }
  open() {
    this.readyState = 1;
    this.handlers.get("open")?.({});
  }
  close() {
    this.readyState = 2;
    this.closed = true;
  }
  send(type: string, id: string, value: unknown = {}) {
    if (this.readyState === 0) this.readyState = 1;
    this.handlers.get(type)?.({ lastEventId: id, data: JSON.stringify(value) });
  }
}
const noticeWire = "e1.1.notice.opaque";
const content = {
  title: "완료 · 작업",
  body: "테스트를 통과했습니다.\nWorkspace · Host",
  quiet: false,
};
const notice = {
  paneId: "00000000-0000-4000-8000-000000000001",
  notificationId: "N".repeat(43),
  daemonId: "host",
  notice: noticeWire,
};
const completion = {
  paneId: "00000000-0000-4000-8000-000000000001",
  notificationId: "N".repeat(43),
  workspaceName: "Workspace",
  tabName: "Tab",
  ...content,
};
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  Feed.instances = [];
  mocks.platform = "macos";
  mocks.systemIdleMs = 1_000;
  mocks.permission = "granted";
  mocks.invoke.mockImplementation(async (command) =>
    command === "notification_permission"
      ? mocks.permission
      : command === "system_idle_ms"
        ? mocks.systemIdleMs
        : true,
  );
  mocks.openNotice.mockResolvedValue({
    purpose: "notice",
    clear: { ...content, workspace: "Workspace", tab: "Tab" },
  });
  vi.stubGlobal("EventSource", Feed);
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["macos", "windows"])(
  "automatically requests permission and displays each completion on %s while focused",
  async (platform) => {
    mocks.platform = platform;
    stop = (await import("./native-notifications")).startNativeNotifications();
    await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
    expect(mocks.invoke).toHaveBeenCalledWith("notification_permission", { request: true });
    const feed = Feed.get(0);
    feed.send("ready", "baseline");
    feed.send("completion", "event-1", notice);
    feed.send("completion", "event-1", notice);
    feed.send("completion", "event-2", notice);
    await vi.waitFor(() =>
      expect(mocks.invoke.mock.calls.filter(([name]) => name === "notification_show")).toHaveLength(
        2,
      ),
    );
    expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("event-2");
  },
);

it("starts delivery without waiting for notification click routing", async () => {
  mocks.listen.mockImplementationOnce(() => new Promise<never>(() => {}));
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  expect(mocks.invoke).toHaveBeenCalledWith("notification_permission", { request: true });
});

it("does not subscribe when OS permission is denied", async () => {
  mocks.permission = "denied";
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledOnce());
  expect(Feed.instances).toHaveLength(0);
});

it("reconnects from the last accepted event after native delivery fails", async () => {
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  feed.send("ready", "baseline");
  await vi.waitFor(() =>
    expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("baseline"),
  );
  mocks.invoke.mockRejectedValueOnce(new Error("native unavailable"));
  vi.useFakeTimers();
  feed.send("completion", "event-1", notice);
  feed.send("completion", "event-2", notice);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(Feed.instances).toHaveLength(2);
  expect(Feed.get(1).url).toContain("after=baseline");
  expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("baseline");
});

it("records notification feed connection failures with an accepted client metric", async () => {
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).onerror?.();
  expect(mocks.telemetry).toHaveBeenCalledWith("client.native_notification_feed_error");
});

it("cleans up delivery and its cursor on logout", async () => {
  const notifications = await import("./native-notifications");
  stop = notifications.startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  await notifications.revokeNativeNotifications();
  Feed.get(0).send("completion", "after-logout", notice);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(Feed.get(0).closed).toBe(true);
  expect(mocks.invoke.mock.calls.filter(([name]) => name === "notification_show")).toHaveLength(0);
  expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBeNull();
  expect(localStorage.getItem("stoa.desktopNotificationSlots")).toBeNull();
});

it("shows nothing and keeps no cursor when permission is denied while a notice opens", async () => {
  let opened: (value: unknown) => void = () => {};
  mocks.openNotice.mockImplementation(
    () =>
      new Promise((resolve) => {
        opened = resolve;
      }),
  );
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("completion", "event-1", notice);
  await vi.waitFor(() => expect(mocks.openNotice).toHaveBeenCalled());
  mocks.permission = "denied";
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(Feed.get(0).closed).toBe(true));
  opened({ purpose: "notice", clear: { ...content, workspace: "Workspace", tab: "Tab" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.invoke.mock.calls.filter(([name]) => name === "notification_show")).toHaveLength(0);
  expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBeNull();
});

it("forgets which notification a Pane shows when logout lands while the shell shows it", async () => {
  let shown: (value: boolean) => void = () => {};
  mocks.invoke.mockImplementation(async (command) => {
    if (command === "notification_permission") return mocks.permission;
    if (command === "notification_show")
      return new Promise<boolean>((resolve) => {
        shown = resolve;
      });
    return true;
  });
  const notifications = await import("./native-notifications");
  stop = notifications.startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("completion", "event-1", notice);
  await vi.waitFor(() =>
    expect(mocks.invoke.mock.calls.some(([name]) => name === "notification_show")).toBe(true),
  );
  await notifications.revokeNativeNotifications();
  shown(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(localStorage.getItem("stoa.desktopNotificationSlots")).toBeNull();
  expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBeNull();
});

it("does not request native notification permission in a browser", async () => {
  mocks.platform = "web";
  stop = (await import("./native-notifications")).startNativeNotifications();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(Feed.instances).toHaveLength(0);
});

it("delivers a question once with its own kind and keeps completions independent", async () => {
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  feed.send("question", "question-1", { ...notice, kind: "question" });
  feed.send("question", "question-1", { ...notice, kind: "question" });
  feed.send("completion", "completion-1", notice);
  await vi.waitFor(() =>
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "notification_show")).toHaveLength(
      2,
    ),
  );
  expect(mocks.invoke).toHaveBeenCalledWith("notification_show", {
    notification: { ...completion, kind: "question" },
  });
});

it("opens the Host's sealed notice before passing content to the shell", async () => {
  const { parseCompletion } = await import("./native-notifications");
  expect(parseCompletion(completion)).toEqual(completion);
  expect(() => parseCompletion({ ...completion, title: "x".repeat(1025) })).toThrow();
  expect(() => parseCompletion({ ...completion, body: 1 })).toThrow();
  const { title: _title, ...untitled } = completion;
  expect(() => parseCompletion(untitled)).toThrow();
  const { quiet: _quiet, ...unmarked } = completion;
  expect(() => parseCompletion(unmarked)).toThrow();
  expect(() => parseCompletion({ ...completion, quiet: "yes" })).toThrow();
  const { notificationId: _id, ...unnamed } = completion;
  expect(() => parseCompletion(unnamed)).toThrow();
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("completion", "completion-1", { ...notice, title: "untrusted plaintext" });
  await vi.waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("notification_show", {
      notification: { ...completion },
    }),
  );
  expect(mocks.openNotice).toHaveBeenCalledWith("host", noticeWire);
});

it("delivers the Host's error attention as its own kind", async () => {
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("failure", "error-1", { ...notice, kind: "error" });
  await vi.waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("notification_show", {
      notification: { ...completion, kind: "error" },
    }),
  );
});

it("removes a shown notification when the feed recalls it, only after showing it", async () => {
  const steps: string[] = [];
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "notification_permission") return mocks.permission;
    if (command === "notification_show") {
      steps.push(
        `show ${(args as { notification: { notificationId: string } }).notification.notificationId}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      steps.push("shown");
    }
    if (command === "notification_dismiss")
      steps.push(`dismiss ${(args as { paneId: string }).paneId}`);
    return true;
  });
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const notificationId = `${"A".repeat(42)}w`;
  const feed = Feed.get(0);
  feed.send("completion", "event-1", { ...notice, notificationId });
  feed.send("dismiss", "event-2", { notificationId });
  await vi.waitFor(() =>
    expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("event-2"),
  );
  expect(steps).toEqual([`show ${notificationId}`, "shown", `dismiss ${notice.paneId}`]);
  expect(mocks.invoke).toHaveBeenCalledWith("notification_show", {
    notification: { ...completion, notificationId },
  });
});

it("recalls a Pane's notification only for the event it still shows, across restarts", async () => {
  const first = "A".repeat(43);
  const second = "B".repeat(43);
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  feed.send("completion", "event-1", { ...notice, notificationId: first });
  feed.send("completion", "event-2", { ...notice, notificationId: second });
  // The question was resolved after the completion replaced it.
  feed.send("dismiss", "event-3", { notificationId: first });
  await vi.waitFor(() =>
    expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("event-3"),
  );
  const dismissals = () =>
    mocks.invoke.mock.calls.filter(([name]) => name === "notification_dismiss");
  expect(dismissals()).toHaveLength(0);
  stop();
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(2));
  Feed.get(1).send("dismiss", "event-4", { notificationId: second });
  await vi.waitFor(() =>
    expect(dismissals()).toEqual([["notification_dismiss", { paneId: notice.paneId }]]),
  );
});

it("marks a notice for an agent still working in the background as quiet", async () => {
  mocks.openNotice.mockResolvedValue({
    purpose: "notice",
    clear: { ...content, workspace: "Workspace", tab: "Tab", quiet: true },
  });
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("completion", "event-1", notice);
  await vi.waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("notification_show", {
      notification: { ...completion, quiet: true },
    }),
  );
});

it("moves on when the OS cannot remove a recalled notification", async () => {
  mocks.invoke.mockImplementation(async (command) => {
    if (command === "notification_permission") return mocks.permission;
    if (command === "notification_dismiss") throw new Error("removal failed");
    return true;
  });
  stop = (await import("./native-notifications")).startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  Feed.get(0).send("completion", "event-1", { ...notice, notificationId: "A".repeat(43) });
  Feed.get(0).send("dismiss", "event-2", { notificationId: "A".repeat(43) });
  await vi.waitFor(() =>
    expect(localStorage.getItem("stoa.desktopNotificationCursor")).toBe("event-2"),
  );
  expect(mocks.telemetry).toHaveBeenCalledWith("client.native_notification_error");
  expect(Feed.instances).toHaveLength(1);
  expect(Feed.get(0).closed).toBe(false);
});

it("reports OS-wide activity even when Stoa blurs, and clears on lock or 60s idle", async () => {
  vi.useFakeTimers();
  const mod = await import("./native-notifications");
  stop = mod.startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  const feedId = new URL(feed.url, "https://stoa.test").searchParams.get("presence");
  expect(feedId).toBeTruthy();

  mocks.systemIdleMs = 4_000;
  feed.open();
  await vi.waitFor(() => expect(mocks.presence).toHaveBeenCalledTimes(1));
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, true, 1, 4_000);

  // Switching to another desktop app (blur) does NOT clear OS-wide presence.
  window.dispatchEvent(new Event("blur"));
  expect(mocks.presence).toHaveBeenCalledTimes(1);

  // Heartbeat refreshes every 10s while OS input stays below 60s.
  mocks.systemIdleMs = 12_000;
  await vi.advanceTimersByTimeAsync(mod.PRESENCE_HEARTBEAT_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(2);
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, true, 2, 12_000);

  // Locking the screen (null) clears presence on the next 5s poll.
  mocks.systemIdleMs = null;
  await vi.advanceTimersByTimeAsync(mod.SYSTEM_POLL_INTERVAL_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(3);
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, false, 3);

  // Reaching 60s OS idle also stays inactive, then resumes once OS input returns.
  mocks.systemIdleMs = mod.SYSTEM_ACTIVE_THRESHOLD_MS;
  await vi.advanceTimersByTimeAsync(mod.SYSTEM_POLL_INTERVAL_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(3);

  mocks.systemIdleMs = 500;
  await vi.advanceTimersByTimeAsync(mod.SYSTEM_POLL_INTERVAL_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(4);
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, true, 4, 500);
});

it("clears OS-wide presence if the native idle probe rejects", async () => {
  vi.useFakeTimers();
  const mod = await import("./native-notifications");
  stop = mod.startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  feed.open();
  await vi.waitFor(() => expect(mocks.presence).toHaveBeenCalledTimes(1));
  expect(mocks.presence).toHaveBeenLastCalledWith(expect.any(String), true, 1, 1_000);

  mocks.invoke.mockImplementation(async (command) => {
    if (command === "notification_permission") return mocks.permission;
    if (command === "system_idle_ms") throw new Error("unavailable");
    return true;
  });
  await vi.advanceTimersByTimeAsync(mod.SYSTEM_POLL_INTERVAL_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(2);
  expect(mocks.presence).toHaveBeenLastCalledWith(expect.any(String), false, 2);
});

it("immediately refreshes presence when fresh OS input arrives while the last reported input is nearing 60s", async () => {
  vi.useFakeTimers();
  const mod = await import("./native-notifications");
  stop = mod.startNativeNotifications();
  await vi.waitFor(() => expect(Feed.instances).toHaveLength(1));
  const feed = Feed.get(0);
  const feedId = new URL(feed.url, "https://stoa.test").searchParams.get("presence");

  mocks.systemIdleMs = 55_000;
  feed.open();
  await vi.waitFor(() => expect(mocks.presence).toHaveBeenCalledTimes(1));
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, true, 1, 55_000);

  // 5s later (before the 10s heartbeat), fresh input in another app resets OS idle to 2s.
  // Desktop must report immediately so the Server's 60s input_at window does not lapse.
  mocks.systemIdleMs = 2_000;
  await vi.advanceTimersByTimeAsync(mod.SYSTEM_POLL_INTERVAL_MS);
  expect(mocks.presence).toHaveBeenCalledTimes(2);
  expect(mocks.presence).toHaveBeenLastCalledWith(feedId, true, 2, 2_000);
});
