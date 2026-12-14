import type { PluginListenerHandle } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";

import { api } from "./api";
import { INSTALLATION_ID_KEY } from "./browser-storage";
import { text } from "./i18n/text";
import { nativeEnvironment, nativeNotificationKey, publishDeepLink } from "./native-bridge";

const COMPLETION_CHANNEL_ID = "agent-completions";

async function ensureCompletionChannel() {
  await PushNotifications.createChannel({
    id: COMPLETION_CHANNEL_ID,
    name: text("native.push.channelName"),
    description: text("native.push.channelDescription"),
    // Reusing the channel lowers its importance unless the user customized it in Android settings.
    importance: 3,
    sound: "default",
    vibration: true,
  });
}

let actionListenerInstalled = false;
export async function installAndroidPushActions() {
  const environment = await nativeEnvironment();
  if (
    actionListenerInstalled ||
    environment?.platform !== "android" ||
    !environment.capabilities.includes("pushV1")
  )
    return;
  await ensureCompletionChannel();
  await PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
    const data = notification.data;
    const value =
      data && typeof data === "object" && typeof data.url === "string"
        ? data.url
        : data && typeof data === "object" && typeof data.paneId === "string"
          ? `/open?paneId=${encodeURIComponent(data.paneId)}`
          : null;
    if (!value) return;
    try {
      const url = new URL(value, window.location.origin);
      if (url.origin === window.location.origin && url.pathname === "/open")
        publishDeepLink(url.toString(), "pushAction");
    } catch {
      // Malformed notification data never changes the current navigation.
    }
  });
  actionListenerInstalled = true;
}

export function installationId() {
  const existing = localStorage.getItem(INSTALLATION_ID_KEY);
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(INSTALLATION_ID_KEY, created);
  return created;
}

// Serialize token updates with logout so a late registration cannot undo revocation.
let mutations: Promise<unknown> = Promise.resolve();
let stopActiveSession: (() => void) | null = null;

function mutatePush(operation: () => Promise<unknown>) {
  const result = mutations.then(operation, operation);
  mutations = result.catch(() => undefined);
  return result;
}

export function startAndroidPush(onError: (error: unknown) => void) {
  stopActiveSession?.();
  let stopped = false;
  let allowed = false;
  let syncing = false;
  let uploadedToken: string | null = null;
  let revoked = false;
  let tokenTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners: PluginListenerHandle[] = [];
  let sync = async (_requestPermission: boolean) => {};
  const resume = () => void sync(false).catch(onError);
  const retry = (error: unknown) => {
    if (stopped) return;
    onError(error);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(resume, 10_000);
  };
  const lifecycle = (event: Event) => {
    if ((event as CustomEvent<{ isActive: boolean }>).detail.isActive) resume();
  };
  const stop = () => {
    stopped = true;
    allowed = false;
    clearTimeout(tokenTimer);
    clearTimeout(retryTimer);
    window.removeEventListener("focus", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("stoa-native-lifecycle", lifecycle);
    for (const listener of listeners) void listener.remove().catch(onError);
    if (stopActiveSession === stop) stopActiveSession = null;
  };
  stopActiveSession = stop;
  const addListener = async (listener: Promise<PluginListenerHandle>) => {
    const handle = await listener;
    if (stopped) await handle.remove();
    else listeners.push(handle);
  };
  void (async () => {
    const environment = await nativeEnvironment();
    if (
      stopped ||
      environment?.platform !== "android" ||
      !environment.capabilities.includes("pushV1")
    )
      return;
    await ensureCompletionChannel();
    if (stopped) return;
    await addListener(
      PushNotifications.addListener("registration", ({ value }) => {
        clearTimeout(tokenTimer);
        if (stopped || !allowed) return;
        void mutatePush(async () => {
          if (stopped || !allowed || uploadedToken === value) return;
          // An app that reads sealed Push gets its notification content sealed to this key.
          const notificationKey = await nativeNotificationKey().catch(() => null);
          await api.registerClientInstallation({
            installationId: installationId(),
            platform: "android",
            shellVersion: environment.shellVersion,
            pushProvider: "fcm",
            token: value,
          });
          if (notificationKey) {
            const { publishNotificationKey } = await import("./e2e/enrollment");
            await publishNotificationKey(installationId(), notificationKey);
          }
          uploadedToken = value;
          revoked = false;
          clearTimeout(retryTimer);
        }).catch(retry);
      }),
    );
    await addListener(
      PushNotifications.addListener("registrationError", ({ error }) => {
        clearTimeout(tokenTimer);
        retry(new Error(error));
      }),
    );
    if (stopped) return;
    sync = async (requestPermission) => {
      if (stopped || syncing) return;
      syncing = true;
      try {
        let permission = await PushNotifications.checkPermissions();
        if (stopped) return;
        if (
          requestPermission &&
          (permission.receive === "prompt" || permission.receive === "prompt-with-rationale")
        ) {
          permission = await PushNotifications.requestPermissions();
        }
        if (stopped) return;
        allowed = permission.receive === "granted";
        if (!allowed) {
          clearTimeout(tokenTimer);
          uploadedToken = null;
          const id = localStorage.getItem(INSTALLATION_ID_KEY);
          if (id && !revoked)
            await mutatePush(async () => {
              if (stopped || allowed) return;
              await api.revokeClientInstallation(id);
              const { forgetNotificationInstallation } = await import("./e2e/enrollment");
              await forgetNotificationInstallation(id);
              revoked = true;
            });
          return;
        }
        clearTimeout(tokenTimer);
        tokenTimer = setTimeout(() => {
          retry(new Error(text("native.push.registrationTimeout")));
        }, 15_000);
        try {
          await PushNotifications.register();
        } catch (error) {
          clearTimeout(tokenTimer);
          retry(error);
        }
      } finally {
        syncing = false;
      }
    };
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    window.addEventListener("stoa-native-lifecycle", lifecycle);
    await sync(true);
  })().catch((error: unknown) => {
    if (!stopped) onError(error);
  });
  return stop;
}

export async function revokeAndroidPush() {
  stopActiveSession?.();
  const environment = await nativeEnvironment();
  if (environment?.platform !== "android" || !environment.capabilities.includes("pushV1")) return;
  const id = localStorage.getItem(INSTALLATION_ID_KEY);
  await mutatePush(async () => {
    if (id) {
      await api.revokeClientInstallation(id);
      const { forgetNotificationInstallation } = await import("./e2e/enrollment");
      await forgetNotificationInstallation(id);
    }
    await PushNotifications.unregister();
  });
}
