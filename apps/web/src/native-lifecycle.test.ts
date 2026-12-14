// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tauri: false,
  tauriLaunchUrl: null as string | null,
  tauriUnlisten: vi.fn(),
  tauriListeners: new Map<string, (event: { payload: unknown }) => void>(),
  listeners: new Map<string, (event: unknown) => void>(),
  remove: vi.fn(),
  toggle: vi.fn(),
  minimize: vi.fn(),
  launch: vi.fn(),
  add: vi.fn(),
  state: vi.fn(),
  telemetry: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => mocks.tauri,
  invoke: async (command: string) => {
    if (command === "native_environment") {
      return {
        protocolMajor: 2,
        protocolMinor: 0,
        shellVersion: "0.2.60",
        platform: "macos",
        appOrigin: window.location.origin,
        capabilities: ["deepLinkV1"],
      };
    }
    if (command === "deep_link_take") return mocks.tauriLaunchUrl;
    return undefined;
  },
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    mocks.tauriListeners.set(name, listener);
    return mocks.tauriUnlisten;
  },
}));
vi.mock("./telemetry", () => ({ recordTelemetry: mocks.telemetry }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => !mocks.tauri,
    getPlatform: () => (mocks.tauri ? "web" : "android"),
  },
  registerPlugin: () => ({
    environment: async () => ({
      protocolMajor: 2,
      protocolMinor: 0,
      shellVersion: "0.2.13",
      platform: "android",
      appOrigin: window.location.origin,
      capabilities: ["lifecycleV1", "deepLinkV1"],
    }),
  }),
}));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: mocks.add,
    toggleBackButtonHandler: mocks.toggle,
    minimizeApp: mocks.minimize,
    getLaunchUrl: mocks.launch,
    getState: mocks.state,
  },
}));
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.tauri = false;
  mocks.tauriLaunchUrl = null;
  mocks.tauriListeners.clear();
  mocks.listeners.clear();
  mocks.remove.mockResolvedValue(undefined);
  mocks.toggle.mockResolvedValue(undefined);
  mocks.minimize.mockResolvedValue(undefined);
  mocks.launch.mockResolvedValue({});
  mocks.state.mockResolvedValue({ isActive: false });
  mocks.add.mockImplementation(async (name: string, listener: (event: unknown) => void) => {
    mocks.listeners.set(name, listener);
    return { remove: mocks.remove };
  });
});
afterEach(() => vi.restoreAllMocks());

test("turns the shipped handler on only while the app takes Back, after its listener", async () => {
  const { registerNativeBack } = await import("./native-back");
  const { installNativeLifecycle } = await import("./native-bridge");
  const [dispose, sameDispose] = await Promise.all([
    installNativeLifecycle(),
    installNativeLifecycle(),
  ]);
  expect(dispose).toBe(sameDispose);
  expect(mocks.add).toHaveBeenCalledTimes(3);
  // With nothing open and no history, Android performs Back and previews going home.
  expect(mocks.toggle).not.toHaveBeenCalled();
  const handler = { priority: 0, available: () => true, dismiss: () => {} };
  const unregister = registerNativeBack(handler);
  await vi.waitFor(() => expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: true }));
  expect(mocks.add.mock.invocationCallOrder[1]).toBeLessThan(
    mocks.toggle.mock.invocationCallOrder[0] ?? -1,
  );
  unregister();
  await vi.waitFor(() => expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: false }));
  const unregisterAgain = registerNativeBack(handler);
  await vi.waitFor(() => expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: true }));
  await dispose();
  await dispose();
  expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: false });
  unregisterAgain();
  expect(mocks.remove).toHaveBeenCalledTimes(3);
  const reinstall = await installNativeLifecycle();
  expect(mocks.add).toHaveBeenCalledTimes(6);
  await reinstall();
});

test("consumed Back stays in the app; exhausted app history minimizes despite WebView history", async () => {
  const { installNativeLifecycle } = await import("./native-bridge");
  const dispose = await installNativeLifecycle();
  const browserBack = vi.spyOn(window.history, "back");
  const consume = (event: Event) => event.preventDefault();
  window.addEventListener("stoa-native-back", consume);
  mocks.listeners.get("backButton")?.({ canGoBack: true });
  expect(mocks.minimize).not.toHaveBeenCalled();
  window.removeEventListener("stoa-native-back", consume);
  mocks.listeners.get("backButton")?.({ canGoBack: true });
  expect(mocks.minimize).toHaveBeenCalledOnce();
  expect(browserBack).not.toHaveBeenCalled();
  await dispose();
});

test("partial initialization cleans up listeners and permits a retry", async () => {
  mocks.launch.mockRejectedValueOnce(new Error("launch failed"));
  const { registerNativeBack } = await import("./native-back");
  const { installNativeLifecycle } = await import("./native-bridge");
  const unregister = registerNativeBack({ priority: 0, available: () => true, dismiss: () => {} });
  await expect(installNativeLifecycle()).rejects.toThrow("launch failed");
  expect(mocks.remove).toHaveBeenCalledTimes(3);
  expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: false });
  const dispose = await installNativeLifecycle();
  expect(mocks.toggle).toHaveBeenLastCalledWith({ enabled: true });
  await dispose();
  unregister();
});

test("consecutive native callbacks see the current navigation state before minimizing", async () => {
  const { nativeBack } = await import("./native-back");
  const { installNativeLifecycle } = await import("./native-bridge");
  // The view runtime the freshly loaded modules use.
  const { effect, root, signal } = await import("@stoa/view");
  const dispose = await installNativeLifecycle();
  const remaining = signal(2);
  let shown = "";
  // A view that takes Back while it has pages to go back through, and shows how many are left.
  const unmount = root((unmount) => {
    nativeBack({
      enabled: () => remaining() > 0,
      priority: 0,
      available: () => true,
      dismiss: () => remaining.update((value) => value - 1),
    });
    effect(() => {
      shown = String(remaining());
    });
    return unmount;
  });
  try {
    mocks.listeners.get("backButton")?.({});
    mocks.listeners.get("backButton")?.({});
    expect(shown).toBe("0");
    expect(mocks.minimize).not.toHaveBeenCalled();
    mocks.listeners.get("backButton")?.({});
    expect(mocks.minimize).toHaveBeenCalledOnce();
  } finally {
    unmount();
    await dispose();
  }
});

async function suspendedLifecycle() {
  const { installNativeLifecycle } = await import("./native-bridge");
  const dispose = await installNativeLifecycle();
  const published: boolean[] = [];
  const record = (event: Event) =>
    published.push((event as CustomEvent<{ isActive: boolean }>).detail.isActive);
  window.addEventListener("stoa-native-lifecycle", record);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  mocks.listeners.get("appStateChange")?.({ isActive: false });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    published,
    show() {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    },
    async cleanup() {
      vi.useRealTimers();
      window.removeEventListener("stoa-native-lifecycle", record);
      await dispose();
    },
  };
}

const gate = (source: string) =>
  expect.objectContaining({ tags: { reason: "nativeStale", source } });

test("a native resume that never arrives is read from the shell when the page shows", async () => {
  const lifecycle = await suspendedLifecycle();
  mocks.state.mockResolvedValue({ isActive: true });
  lifecycle.show();
  await vi.waitFor(() => expect(lifecycle.published).toEqual([false, true]));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.telemetry).toHaveBeenCalledWith("client.connection_gate", gate("visibility"));
  await lifecycle.cleanup();
});

test("a native resume that trails the page by a moment needs no record", async () => {
  const lifecycle = await suspendedLifecycle();
  mocks.state.mockResolvedValue({ isActive: true });
  lifecycle.show();
  await vi.waitFor(() => expect(lifecycle.published).toEqual([false, true]));
  mocks.listeners.get("appStateChange")?.({ isActive: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.telemetry).not.toHaveBeenCalledWith("client.connection_gate", expect.anything());
  await lifecycle.cleanup();
});

test("input on a visible page proves the foreground when the shell still reports inactive", async () => {
  const lifecycle = await suspendedLifecycle();
  lifecycle.show();
  await Promise.resolve();
  expect(lifecycle.published).toEqual([false]);
  window.dispatchEvent(new Event("pointerdown"));
  expect(lifecycle.published).toEqual([false, true]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.telemetry).toHaveBeenCalledWith("client.connection_gate", gate("input"));
  await lifecycle.cleanup();
});

test("a background trip's late inactive event cannot suspend an active, visible app", async () => {
  const lifecycle = await suspendedLifecycle();
  mocks.listeners.get("appStateChange")?.({ isActive: true });
  lifecycle.show();
  mocks.state.mockResolvedValue({ isActive: true });
  mocks.listeners.get("appStateChange")?.({ isActive: false });
  await vi.waitFor(() => expect(lifecycle.published).toEqual([false, true, false, true]));
  await lifecycle.cleanup();
});

test("a return the browser reports as offline is recorded", async () => {
  const lifecycle = await suspendedLifecycle();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  lifecycle.show();
  expect(mocks.telemetry).toHaveBeenCalledWith("client.connection_gate", {
    tags: { reason: "offline", source: "visibility" },
  });
  await lifecycle.cleanup();
});

test("Desktop deepLinkV1 forwards launch and live stoa-deep-link events to the shell deep-link router", async () => {
  mocks.tauri = true;
  const launchUrl = `${window.location.origin}/open?paneId=019c1234-5678-7abc-8def-0123456789aa`;
  mocks.tauriLaunchUrl = launchUrl;
  const { installNativeLifecycle, peekPendingDeepLink } = await import("./native-bridge");
  const seen: string[] = [];
  const onLink = (event: Event) => seen.push((event as CustomEvent<{ url: string }>).detail.url);
  window.addEventListener("stoa-native-deep-link", onLink);
  const dispose = await installNativeLifecycle();
  try {
    expect(seen).toEqual([launchUrl]);
    const liveUrl = `${window.location.origin}/open?paneId=019c1234-5678-7abc-8def-0123456789ab`;
    mocks.tauriListeners.get("stoa-deep-link")?.({ payload: liveUrl });
    expect(seen).toEqual([launchUrl, liveUrl]);
    expect(peekPendingDeepLink()?.url).toBe(liveUrl);
  } finally {
    window.removeEventListener("stoa-native-deep-link", onLink);
    await dispose();
    expect(mocks.tauriUnlisten).toHaveBeenCalledOnce();
  }
});
