import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { HUMAN_INPUT } from "./access-activity";
import { api } from "./api";
import { language, text } from "./i18n/text";
import { nativeEnvironment, publishDeepLink } from "./native-bridge";
import { revokeAndroidPush, startAndroidPush } from "./native-push";
import { recordTelemetry } from "./telemetry";

const CURSOR_KEY = "stoa.desktopNotificationCursor";
/** Which event's notification each Pane shows on this computer, by `notificationId`. */
const SLOTS_KEY = "stoa.desktopNotificationSlots";
/** Panes remembered; a Pane's entry leaves when its notification is recalled. */
const MAX_SLOTS = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// The event's SHA-256 as unpadded base64url, as Android notifications use it.
const NOTIFICATION_ID = /^[A-Za-z0-9_-]{43}$/;
/** OS-wide idle threshold under which this Desktop counts as actively used. */
export const SYSTEM_ACTIVE_THRESHOLD_MS = 60_000;
/** How often the Desktop probes OS-wide idle time and screen lock state. */
export const SYSTEM_POLL_INTERVAL_MS = 5_000;
/** How often an active Desktop refreshes its Server presence heartbeat. */
export const PRESENCE_HEARTBEAT_MS = 10_000;
/** Tolerance so async IPC jitter on the 10s poll tick does not delay a heartbeat to 15s. */
const PRESENCE_HEARTBEAT_JITTER_MS = 500;
/** Refresh immediately when fresh input rescues a reported input timestamp nearing expiry. */
const PRESENCE_INPUT_RESCUE_AGE_MS =
  SYSTEM_ACTIVE_THRESHOLD_MS - PRESENCE_HEARTBEAT_MS - SYSTEM_POLL_INTERVAL_MS;
let stopActiveSession: (() => void) | null = null;

function report(error: unknown) {
  recordTelemetry("client.native_notification_error");
  window.dispatchEvent(
    new CustomEvent("stoa-native-error", {
      detail: {
        message:
          error instanceof Error ? error.message : text("native.notifications.connectFailed"),
      },
    }),
  );
}

export function startNativeNotifications() {
  stopActiveSession?.();
  let stopped = false;
  let stopPlatform: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    stopPlatform?.();
    if (stopActiveSession === stop) stopActiveSession = null;
  };
  stopActiveSession = stop;
  void nativeEnvironment()
    .then((environment) => {
      if (stopped || !environment) return;
      if (environment.platform === "android" && environment.capabilities.includes("pushV1")) {
        stopPlatform = startAndroidPush(report);
      } else if (environment.capabilities.includes("notificationV1")) {
        stopPlatform = startDesktopNotifications(report);
      }
    })
    .catch(report);
  return stop;
}

export async function revokeNativeNotifications() {
  stopActiveSession?.();
  localStorage.removeItem(CURSOR_KEY);
  localStorage.removeItem(SLOTS_KEY);
  await revokeAndroidPush();
}

async function openCompletion(value: unknown) {
  if (!value || typeof value !== "object")
    throw new Error(text("native.notifications.invalidData"));
  const event = value as { daemonId?: unknown; notice?: unknown };
  if (typeof event.daemonId !== "string" || typeof event.notice !== "string") return null;
  const { openSealedHostValue } = await import("./e2e/runtime");
  const opened = await openSealedHostValue(event.daemonId, event.notice);
  if (opened.purpose !== "notice") throw new Error(text("native.notifications.invalidSeal"));
  type Words = { title: string; body: string; workspace: string; tab: string };
  const content = opened.clear as Words & {
    quiet?: unknown;
    languages?: Record<string, Words | undefined>;
  };
  // A Host without words in this page's language leaves the notice in its own.
  const words = content.languages?.[language] ?? content;
  return parseCompletion({
    ...value,
    title: words.title,
    body: words.body,
    workspaceName: words.workspace,
    tabName: words.tab,
    quiet: content.quiet,
  });
}

export function parseCompletion(value: unknown) {
  if (!value || typeof value !== "object")
    throw new Error(text("native.notifications.invalidData"));
  const item = value as {
    paneId?: unknown;
    notificationId?: unknown;
    workspaceName?: unknown;
    tabName?: unknown;
    kind?: unknown;
    title?: unknown;
    body?: unknown;
    quiet?: unknown;
  };
  if (
    typeof item.notificationId !== "string" ||
    !NOTIFICATION_ID.test(item.notificationId) ||
    (item.kind != null &&
      item.kind !== "completion" &&
      item.kind !== "question" &&
      item.kind !== "error") ||
    typeof item.paneId !== "string" ||
    !UUID.test(item.paneId) ||
    typeof item.workspaceName !== "string" ||
    item.workspaceName.length > 1024 ||
    typeof item.tabName !== "string" ||
    item.tabName.length > 1024 ||
    typeof item.title !== "string" ||
    item.title.length > 1024 ||
    typeof item.body !== "string" ||
    item.body.length > 4096 ||
    typeof item.quiet !== "boolean"
  ) {
    throw new Error(text("native.notifications.invalidData"));
  }
  return {
    paneId: item.paneId,
    notificationId: item.notificationId,
    workspaceName: item.workspaceName,
    tabName: item.tabName,
    ...(item.kind === "question" || item.kind === "error" ? { kind: item.kind } : {}),
    // The Daemon's title and body, which Android Push shows too.
    title: item.title,
    body: item.body,
    // An agent that goes on once its background work ends, shown without sound.
    quiet: item.quiet,
  };
}

/** The `notificationId` each Pane's notification shows, oldest Pane first. */
function loadSlots() {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SLOTS_KEY) ?? "[]");
    if (
      Array.isArray(value) &&
      value.every(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          UUID.test(entry[0]) &&
          typeof entry[1] === "string" &&
          NOTIFICATION_ID.test(entry[1]),
      )
    )
      return new Map(value as [string, string][]);
  } catch {
    // Unreadable state only forgets which notifications this computer can recall.
  }
  return new Map<string, string>();
}

export function parseRecall(value: unknown) {
  const id = (value as { notificationId?: unknown } | null)?.notificationId;
  if (typeof id !== "string" || !NOTIFICATION_ID.test(id))
    throw new Error(text("native.notifications.invalidData"));
  return id;
}

function startDesktopNotifications(onError: (error: unknown) => void) {
  let stopped = false;
  let allowed = false;
  let checking = false;
  let source: EventSource | null = null;
  let cursor = localStorage.getItem(CURSOR_KEY);
  // The shell shows one notification per Pane, so a recall must reach only the event the Pane
  // still shows: a late read of an earlier event never removes the one that replaced it.
  const slots = loadSlots();
  const saveSlots = () => localStorage.setItem(SLOTS_KEY, JSON.stringify([...slots]));
  let processing: Promise<unknown> = Promise.resolve();
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  let feedErrorReported = false;
  let feedId: string | undefined;
  let inputSequence = 0;
  let presenceActive = false;
  let lastPresenceSentAt = -Infinity;
  let lastReportedInputAt = -Infinity;
  let polling = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  const isFeedOpen = () => Boolean(feedId && allowed && source && source.readyState === 1);

  const sendInactive = () => {
    const activeFeed = feedId;
    const wasActive = presenceActive;
    presenceActive = false;
    lastPresenceSentAt = -Infinity;
    lastReportedInputAt = -Infinity;
    if (activeFeed && wasActive)
      void api.desktopPresence(activeFeed, false, ++inputSequence).catch(() => {});
  };

  const sendActive = (idleMs: number, now = Date.now()) => {
    if (!isFeedOpen() || !feedId) return;
    const clampedIdleMs = Math.max(0, Math.round(idleMs));
    const observedInputAt = now - clampedIdleMs;
    const elapsedSinceSend = now - lastPresenceSentAt;
    const heartbeatDue =
      !presenceActive ||
      elapsedSinceSend < 0 ||
      elapsedSinceSend >= PRESENCE_HEARTBEAT_MS - PRESENCE_HEARTBEAT_JITTER_MS;
    const rescuesExpiringInput =
      presenceActive &&
      now - lastReportedInputAt >= PRESENCE_INPUT_RESCUE_AGE_MS &&
      observedInputAt > lastReportedInputAt + 1_000;
    if (!heartbeatDue && !rescuesExpiringInput) return;
    const activeFeed = feedId;
    presenceActive = true;
    lastPresenceSentAt = now;
    lastReportedInputAt = observedInputAt;
    void api.desktopPresence(activeFeed, true, ++inputSequence, clampedIdleMs).catch(() => {
      if (feedId === activeFeed) lastPresenceSentAt = -Infinity;
    });
  };

  const pollActivity = async () => {
    if (stopped || !isFeedOpen() || !feedId || polling) return;
    const currentFeed = feedId;
    const polledAt = Date.now();
    polling = true;
    try {
      const idleMs = await invoke<number | null>("system_idle_ms");
      if (stopped || feedId !== currentFeed || !isFeedOpen()) return;
      if (
        typeof idleMs === "number" &&
        Number.isFinite(idleMs) &&
        idleMs >= 0 &&
        idleMs < SYSTEM_ACTIVE_THRESHOLD_MS
      ) {
        sendActive(idleMs, polledAt);
      } else {
        sendInactive();
      }
    } catch {
      // Never suppress mobile Push if the native idle probe cannot be read.
      if (feedId === currentFeed) sendInactive();
    } finally {
      polling = false;
    }
  };

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const startPolling = () => {
    stopPolling();
    if (!feedId) return;
    pollTimer = setInterval(() => {
      void pollActivity();
    }, SYSTEM_POLL_INTERVAL_MS);
  };

  const input = (event: Event) => {
    // Returning directly to Stoa after being idle reports active immediately.
    if (!event.isTrusted || !isFeedOpen() || presenceActive) return;
    sendActive(0);
  };

  // OS-wide activity decides presence: backgrounding Stoa while still using the computer keeps
  // Desktop active so mobile Push stays suppressed and Desktop OS banners keep arriving.
  const visibility = () => {
    if (!document.hidden) void pollActivity();
  };

  for (const type of HUMAN_INPUT)
    window.addEventListener(type, input, { capture: true, passive: true });
  window.addEventListener("pagehide", sendInactive);
  document.addEventListener("visibilitychange", visibility);

  const saveCursor = (value: string) => {
    cursor = value;
    localStorage.setItem(CURSOR_KEY, value);
  };
  const disconnect = () => {
    stopPolling();
    sendInactive();
    feedId = undefined;
    source?.close();
    source = null;
  };
  const reconnect = () => {
    disconnect();
    clearTimeout(retry);
    retry = setTimeout(() => {
      void processing.then(() => {
        if (!stopped && allowed) connect();
      });
    }, 2_000);
  };
  const connect = () => {
    if (stopped || !allowed || source) return;
    const epoch = ++generation;
    const query = new URLSearchParams();
    if (cursor) query.set("after", cursor);
    feedId = crypto.randomUUID();
    query.set("presence", feedId);
    const stream = new EventSource(`/api/agent-completions?${query}`);
    source = stream;
    stream.addEventListener("open", () => {
      if (source !== stream || stopped) return;
      startPolling();
      void pollActivity();
    });
    // Events are handled in feed order, so a notification is shown before its recall removes it.
    const consume = (event: MessageEvent, action: "advance" | "show" | "dismiss") => {
      feedErrorReported = false;
      processing = processing
        .then(async () => {
          if (stopped || !allowed || epoch !== generation) return;
          const eventId = event.lastEventId;
          if (!eventId || eventId.length > 8192)
            throw new Error(text("native.notifications.invalidId"));
          if (eventId === cursor) return;
          if (action === "show") {
            const notification = await openCompletion(JSON.parse(String(event.data)));
            if (stopped || !allowed || epoch !== generation) return;
            if (notification) {
              const shown = await invoke<boolean>("notification_show", { notification });
              // Logout or a permission change while the shell showed it has already cleared this.
              if (stopped || !allowed || epoch !== generation) return;
              if (shown) {
                slots.delete(notification.paneId);
                slots.set(notification.paneId, notification.notificationId);
                for (const pane of slots.keys()) {
                  if (slots.size <= MAX_SLOTS) break;
                  slots.delete(pane);
                }
                saveSlots();
              }
            }
          } else if (action === "dismiss") {
            const notificationId = parseRecall(JSON.parse(String(event.data)));
            // A recall is best effort: a native failure is recorded and the feed moves on, so one
            // notification the OS cannot remove never replays the feed.
            const paneId = [...slots].find(([, shown]) => shown === notificationId)?.[0];
            if (paneId) {
              await invoke("notification_dismiss", { paneId }).catch(() =>
                recordTelemetry("client.native_notification_error"),
              );
              if (stopped || !allowed || epoch !== generation) return;
              slots.delete(paneId);
              saveSlots();
            }
          }
          saveCursor(eventId);
        })
        .catch((error: unknown) => {
          if (stopped || epoch !== generation) return;
          // Do not advance past a failed native delivery; replay from the last accepted event.
          generation += 1;
          onError(error);
          reconnect();
        });
    };
    stream.addEventListener("ready", (event) => {
      if (source === stream && feedId && pollTimer === undefined) {
        startPolling();
        void pollActivity();
      }
      consume(event as MessageEvent, "advance");
    });
    stream.addEventListener("completion", (event) => consume(event as MessageEvent, "show"));
    stream.addEventListener("question", (event) => consume(event as MessageEvent, "show"));
    stream.addEventListener("failure", (event) => consume(event as MessageEvent, "show"));
    stream.addEventListener("dismiss", (event) => consume(event as MessageEvent, "dismiss"));
    stream.onerror = () => {
      if (source !== stream) return;
      if (!feedErrorReported) {
        feedErrorReported = true;
        recordTelemetry("client.native_notification_feed_error");
      }
      reconnect();
    };
  };

  const check = async (request: boolean) => {
    if (stopped || checking) return;
    checking = true;
    try {
      const permission = await invoke<string>("notification_permission", { request });
      if (stopped) return;
      allowed = permission === "granted";
      if (allowed) {
        connect();
        void pollActivity();
      } else {
        generation += 1;
        disconnect();
        clearTimeout(retry);
        cursor = null;
        localStorage.removeItem(CURSOR_KEY);
        slots.clear();
        localStorage.removeItem(SLOTS_KEY);
      }
    } finally {
      checking = false;
    }
  };
  const resume = () => void check(false).catch(onError);
  window.addEventListener("focus", resume);
  window.addEventListener("online", resume);
  // Notification delivery must not wait for the click-routing listener. A native event listener
  // may take an unbounded amount of time to register, while permission and the SSE feed are
  // independent and should start as soon as the authenticated Desktop shell is ready.
  void check(true).catch(onError);
  void listen<string>("stoa-notification-open", ({ payload }) => {
    if (!stopped && UUID.test(payload))
      publishDeepLink(
        `${window.location.origin}/open?paneId=${encodeURIComponent(payload)}`,
        "desktopNotification",
      );
  })
    .then((remove) => {
      if (stopped) remove();
      else unlisten = remove;
    })
    .catch(onError);
  return () => {
    stopped = true;
    allowed = false;
    disconnect();
    clearTimeout(retry);
    unlisten?.();
    for (const type of HUMAN_INPUT) window.removeEventListener(type, input, true);
    window.removeEventListener("pagehide", sendInactive);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("focus", resume);
    window.removeEventListener("online", resume);
  };
}
