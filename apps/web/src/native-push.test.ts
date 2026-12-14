// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { value?: string; error?: string }) => void>(),
  permission: "prompt",
  result: "granted",
  token: "initial-token",
  emitToken: true,
  request: vi.fn(),
  register: vi.fn(),
  upload: vi.fn(async (_value: unknown) => {}),
  revoke: vi.fn(async (_id: string) => {}),
  unregister: vi.fn(async () => {}),
  notificationKey: null as string | null,
  deliver: vi.fn(async (_installation: string, _key: string) => {}),
}));
vi.mock("./api", () => ({
  api: {
    registerClientInstallation: mocks.upload,
    revokeClientInstallation: mocks.revoke,
  },
}));
vi.mock("./e2e/enrollment", () => ({
  publishNotificationKey: mocks.deliver,
  forgetNotificationInstallation: vi.fn(async () => {}),
}));
vi.mock("./native-bridge", () => ({
  nativeEnvironment: async () => ({
    platform: "android",
    shellVersion: "0.2.8",
    capabilities: ["pushV1"],
  }),
  nativeNotificationKey: async () => mocks.notificationKey,
  publishDeepLink: vi.fn(),
}));
vi.mock("@capacitor/push-notifications", () => ({
  PushNotifications: {
    createChannel: async () => {},
    checkPermissions: async () => ({ receive: mocks.permission }),
    requestPermissions: async () => {
      mocks.request();
      mocks.permission = mocks.result;
      return { receive: mocks.result };
    },
    register: async () => {
      mocks.register();
      if (mocks.emitToken) mocks.listeners.get("registration")?.({ value: mocks.token });
    },
    unregister: mocks.unregister,
    addListener: async (
      name: string,
      listener: (event: { value?: string; error?: string }) => void,
    ) => {
      mocks.listeners.set(name, listener);
      return {
        remove: async () => {
          if (mocks.listeners.get(name) === listener) mocks.listeners.delete(name);
        },
      };
    },
  },
}));
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  mocks.listeners.clear();
  mocks.permission = "prompt";
  mocks.result = "granted";
  mocks.token = "initial-token";
  mocks.emitToken = true;
  mocks.notificationKey = null;
  mocks.upload.mockImplementation(async () => {});
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

it("registers the token and queues the app notification key for Host delivery", async () => {
  mocks.notificationKey = "k".repeat(392);
  const push = await import("./native-push");
  stop = push.startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
  expect(mocks.upload).toHaveBeenLastCalledWith(
    expect.objectContaining({ token: "initial-token" }),
  );
  expect(mocks.upload.mock.calls[0]?.[0]).not.toHaveProperty("notificationKey");
  await vi.waitFor(() =>
    expect(mocks.deliver).toHaveBeenCalledWith(expect.any(String), "k".repeat(392)),
  );
});

it("requests OS permission and registers automatically, then follows token rotation", async () => {
  const push = await import("./native-push");
  stop = push.startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
  expect(mocks.request).toHaveBeenCalledOnce();
  mocks.listeners.get("registration")?.({ value: "rotated-token" });
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
  expect(mocks.upload.mock.calls[1]?.[0]).toMatchObject({
    token: "rotated-token",
    platform: "android",
  });
});

it("respects denial and revokes an existing installation without a registration request", async () => {
  localStorage.setItem("stoa.nativeInstallationId", "existing-installation");
  mocks.permission = "denied";
  stop = (await import("./native-push")).startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("existing-installation"));
  expect(mocks.request).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it("registers after OS settings grant permission on resume without another permission prompt", async () => {
  mocks.permission = "denied";
  stop = (await import("./native-push")).startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.listeners.has("registrationError")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  mocks.permission = "granted";
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive: true } }));
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
  expect(mocks.request).not.toHaveBeenCalled();
});

it("handles Android's rationale permission state", async () => {
  mocks.permission = "prompt-with-rationale";
  stop = (await import("./native-push")).startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
  expect(mocks.request).toHaveBeenCalledOnce();
});

it("serializes logout after an in-flight registration and removes rotation listeners", async () => {
  let finish: (() => void) | undefined;
  mocks.upload.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const push = await import("./native-push");
  stop = push.startAndroidPush(vi.fn());
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
  const logout = push.revokeAndroidPush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mocks.revoke).not.toHaveBeenCalled();
  finish?.();
  await logout;
  expect(mocks.revoke).toHaveBeenCalledOnce();
  expect(mocks.unregister).toHaveBeenCalledOnce();
  expect(mocks.listeners.size).toBe(0);
});

it("retries a missing token callback and clears timers when the session stops", async () => {
  mocks.emitToken = false;
  vi.useFakeTimers();
  const onError = vi.fn();
  stop = (await import("./native-push")).startAndroidPush(onError);
  await vi.advanceTimersByTimeAsync(15_001);
  expect(onError).toHaveBeenCalledOnce();
  expect(mocks.upload).not.toHaveBeenCalled();
  mocks.emitToken = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(mocks.register).toHaveBeenCalledTimes(2);
  expect(mocks.upload).toHaveBeenCalledOnce();
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a failed server registration without requiring another user action", async () => {
  mocks.upload.mockRejectedValueOnce(new Error("temporarily offline"));
  vi.useFakeTimers();
  stop = (await import("./native-push")).startAndroidPush(vi.fn());
  await vi.advanceTimersByTimeAsync(10_001);
  expect(mocks.upload).toHaveBeenCalledTimes(2);
});
