import { App as CapacitorApp } from "@capacitor/app";
import {
  Capacitor,
  type PluginListenerHandle,
  registerPlugin,
  SystemBars,
  SystemBarsStyle,
} from "@capacitor/core";
import { bytesToBase64 } from "@stoa/agent-core/attachment-bytes";
import { appAddress } from "@stoa/agent-core/external-link";
import { confirmDialog } from "@stoa/agent-core/utils/confirm-dialog";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { language, text } from "./i18n/text";
import { hasNativeBack, subscribeNativeBack } from "./native-back";
import { recordTelemetry } from "./telemetry";
import { publishDeepLink } from "./workspace-shell/deep-links";

// The deep-link store lives beside the shell's router; the native publishers and existing
// importers keep reaching it through the bridge.
export {
  clearPendingDeepLink,
  type PendingDeepLink,
  peekPendingDeepLink,
  publishDeepLink,
} from "./workspace-shell/deep-links";

export const NATIVE_BRIDGE_PROTOCOL_MAJOR = 2;

export type NativePlatform = "macos" | "windows" | "android";
export type NativeCapability =
  | "controlSocketV1"
  | "windowV1"
  | "systemWindowControlsV1"
  | "agentLoopbackV1"
  | "opaqueAgentCarrierV1"
  | "terminalIpcV1"
  | "notificationV1"
  | "questionNotificationV1"
  | "errorNotificationV1"
  | "notificationDismissV1"
  | "lifecycleV1"
  | "keyboardHapticsV1"
  | "pushV1"
  | "deepLinkV1"
  | "appLinkV1"
  | "fileOpenV1"
  | "localMediaV1"
  | "localPreviewV1"
  | "downloadV1"
  | "imageDownloadV1"
  | "downloadStatusV1"
  | "releaseDownloadV1"
  | "hapticsV1"
  | "serversV1"
  | "sealedDaemonPickerV1"
  | "sealedPushV1"
  | "processMetricsV1"
  | "systemActivityV1"
  | "appUpdateV1"
  | "inviteFragmentV1"
  | "invitationConfirmV1"
  | "previewFrameV1"
  | "browserPaneV1";

export interface NativeEnvironment {
  protocolMajor: number;
  protocolMinor: number;
  shellVersion: string;
  platform: NativePlatform;
  appOrigin: string;
  capabilities: NativeCapability[];
  windowChrome?: NativeWindowChrome | null;
  localDaemonId?: string | null;
}

export interface NativeWindowChrome {
  kind: "systemOverlay" | "systemTitlebar";
  leftInset: number;
  rightInset: number;
  height: number;
}

/**
 * The view's place in CSS pixels and the radii its corners take from the elements that clip it,
 * top-left, top-right, bottom-right and bottom-left.
 */
export interface NativeBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  radii: [number, number, number, number];
}

export type NativeBrowserAction =
  | { type: "navigate"; url: string }
  | { type: "html"; html: string }
  | { type: "layout"; bounds: NativeBrowserBounds | null }
  | { type: "status" }
  | { type: "close" };

interface NativeBrowserStatus {
  url?: string | null;
  loading?: boolean;
  focused?: boolean;
  failed?: boolean;
  error?: string | null;
}

export function browserPaneCommand(paneId: string, action: NativeBrowserAction) {
  const command = { paneId, action };
  return isTauri()
    ? invoke<NativeBrowserStatus>("browser_pane", command)
    : capacitorNative.browserPane(command);
}

interface StoaNativePlugin {
  openAppLink(request: { url: string }): Promise<void>;
  browserPane(command: {
    paneId: string;
    action: NativeBrowserAction;
  }): Promise<NativeBrowserStatus>;
  environment(): Promise<unknown>;
  keyboardHaptic(): Promise<void>;
  haptic(request: { kind: HapticKind }): Promise<void>;
  download(request: {
    url: string;
    fileName: string;
    mimeType?: string;
    key?: string;
  }): Promise<AndroidDownload>;
  saveImage(request: { fileName: string; mimeType: string; data: string }): Promise<void>;
  downloads(): Promise<{ items: AndroidDownload[] }>;
  cancelDownload(request: { id: string }): Promise<void>;
  dismissDownload(request: { id: string }): Promise<void>;
  servers(): Promise<{ servers?: unknown }>;
  notificationKey(): Promise<{ key?: unknown }>;
  daemonPickerOpen(request: {
    daemonId: string | null;
    daemons: NativeDaemonChoice[];
    anchor: PickerAnchor;
  }): Promise<void>;
  launcherOpen(): Promise<void>;
  invitationConfirmed(): Promise<{ confirmed?: unknown }>;
  appUpdateCheck(): Promise<{ version?: unknown }>;
  appUpdateInstall(request: { version: string }): Promise<void>;
  addListener(
    eventName: "appUpdate",
    listener: (event: AppUpdateEvent) => void,
  ): Promise<PluginListenerHandle>;
}

const capacitorNative = registerPlugin<StoaNativePlugin>("StoaNative");
setClientEnvironment(isTauri() ? "desktop" : Capacitor.isNativePlatform() ? "android" : "web");
const CAPABILITIES = new Set<NativeCapability>([
  "controlSocketV1",
  "windowV1",
  "systemWindowControlsV1",
  "terminalIpcV1",
  "agentLoopbackV1",
  "opaqueAgentCarrierV1",
  "notificationV1",
  "questionNotificationV1",
  "errorNotificationV1",
  "notificationDismissV1",
  "lifecycleV1",
  "keyboardHapticsV1",
  "pushV1",
  "deepLinkV1",
  "appLinkV1",
  "fileOpenV1",
  "localMediaV1",
  "localPreviewV1",
  "downloadV1",
  "imageDownloadV1",
  "downloadStatusV1",
  "releaseDownloadV1",
  "hapticsV1",
  "serversV1",
  "sealedDaemonPickerV1",
  "sealedPushV1",
  "processMetricsV1",
  "systemActivityV1",
  "appUpdateV1",
  "inviteFragmentV1",
  "invitationConfirmV1",
  "previewFrameV1",
  "browserPaneV1",
]);

export class NativeBridgeError extends Error {
  constructor(
    readonly code:
      | "unavailable"
      | "unsupported"
      | "denied"
      | "invalid"
      | "disconnected"
      | "internal",
    message: string,
  ) {
    super(message);
    this.name = "NativeBridgeError";
  }
}

export function parseNativeEnvironment(value: unknown, origin = window.location.origin) {
  if (!value || typeof value !== "object")
    throw new NativeBridgeError("invalid", "Native bridge handshake is invalid");
  const item = value as Partial<NativeEnvironment>;
  if (
    !Number.isInteger(item.protocolMajor) ||
    !Number.isInteger(item.protocolMinor) ||
    typeof item.shellVersion !== "string" ||
    !["macos", "windows", "android"].includes(item.platform ?? "") ||
    typeof item.appOrigin !== "string" ||
    !Array.isArray(item.capabilities) ||
    !item.capabilities.every((capability) => typeof capability === "string") ||
    !isNativeWindowChrome(item.windowChrome) ||
    !isOptionalUuid(item.localDaemonId)
  )
    throw new NativeBridgeError("invalid", "Native bridge handshake fields are invalid");
  if (item.protocolMajor !== NATIVE_BRIDGE_PROTOCOL_MAJOR)
    throw new NativeBridgeError("unsupported", text("native.errors.updateApp"));
  if (item.appOrigin !== origin)
    throw new NativeBridgeError("denied", "Native bridge origin does not match this page");
  // A newer shell may offer what this page does not know yet; each Server serves its own Web, so
  // the page uses what it knows instead of refusing the shell.
  return {
    ...item,
    capabilities: item.capabilities.filter((capability) => CAPABILITIES.has(capability)),
  } as NativeEnvironment;
}

function isOptionalUuid(value: unknown) {
  return (
    value == null ||
    (typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
  );
}

export type DesktopRelayState = "ready" | "checking" | "updateRequired";

/** A Desktop shell carries Agent and Terminal frames once its handshake succeeds; one that fails
 * the handshake needs an update. */
export function desktopRelayState(
  environment: NativeEnvironment | null | undefined,
): DesktopRelayState {
  if (!isTauri() || environment) return "ready";
  return environment === undefined ? "checking" : "updateRequired";
}

let environmentPromise: Promise<NativeEnvironment | null> | null = null;
let resolvedEnvironment: NativeEnvironment | null = null;

export function nativeEnvironment(): Promise<NativeEnvironment | null> {
  if (environmentPromise) return environmentPromise;
  environmentPromise = (async () => {
    let value: unknown;
    if (isTauri()) value = await invoke("native_environment");
    else if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android")
      value = await capacitorNative.environment();
    else return null;
    const environment = parseNativeEnvironment(value);
    resolvedEnvironment = environment;
    setClientEnvironment(
      environment.platform === "android" ? "android" : "desktop",
      environment.platform,
      environment.shellVersion,
      environment.windowChrome,
    );
    return environment;
  })().catch((reason: unknown) => {
    environmentPromise = null;
    throw reason instanceof NativeBridgeError
      ? reason
      : new NativeBridgeError(
          "unavailable",
          reason instanceof Error ? reason.message : "Native bridge unavailable",
        );
  });
  return environmentPromise;
}

function setClientEnvironment(
  client: "web" | "desktop" | "android",
  platform?: NativePlatform,
  shellVersion?: string,
  windowChrome?: NativeWindowChrome | null,
) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.client = client;
  if (platform) document.documentElement.dataset.nativePlatform = platform;
  if (shellVersion) document.documentElement.dataset.nativeShell = shellVersion;
  if (windowChrome) {
    document.documentElement.dataset.nativeWindowChrome = windowChrome.kind;
    document.documentElement.style.setProperty(
      "--native-caption-inset-left",
      `${windowChrome.leftInset}px`,
    );
    document.documentElement.style.setProperty(
      "--native-caption-inset-right",
      `${windowChrome.rightInset}px`,
    );
    document.documentElement.style.setProperty(
      "--native-caption-height",
      `${windowChrome.height}px`,
    );
  }
}

function isNativeWindowChrome(value: unknown) {
  if (value == null) return true;
  if (typeof value !== "object") return false;
  const chrome = value as Partial<NativeWindowChrome>;
  return (
    ["systemOverlay", "systemTitlebar"].includes(chrome.kind ?? "") &&
    Number.isFinite(chrome.leftInset) &&
    Number.isFinite(chrome.rightInset) &&
    Number.isFinite(chrome.height) &&
    (chrome.leftInset ?? -1) >= 0 &&
    (chrome.rightInset ?? -1) >= 0 &&
    (chrome.height ?? -1) >= 0
  );
}

export interface NativeTerminalRequest {
  daemonId: string;
  paneId: string;
  attachmentId: string;
  attachFrame: ArrayBuffer;
}

type NativeTerminalEvent =
  | { type: "frame"; frame: number[] }
  | { type: "closed" }
  | { type: "error"; code: string };

export interface NativeTerminalStream {
  send(frame: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
}

export async function openNativeTerminal(
  request: NativeTerminalRequest,
  onFrame: (frame: Uint8Array) => void,
  onClosed: (code?: string) => void,
): Promise<NativeTerminalStream | null> {
  const environment = await nativeEnvironment();
  if (!environment?.capabilities.includes("terminalIpcV1") || !isTauri()) return null;
  const events = new Channel<NativeTerminalEvent>();
  events.onmessage = (event) => {
    if (event.type === "frame") onFrame(Uint8Array.from(event.frame));
    else onClosed(event.type === "error" ? event.code : undefined);
  };
  const streamId = await invoke<string>("terminal_open", {
    request: { ...request, attachFrame: Array.from(new Uint8Array(request.attachFrame)) },
    onEvent: events,
  });
  let closed = false;
  // Tauri may run concurrent async commands in any order. Each frame waits for the previous
  // one, and after a failed frame none of the later ones is sent, so the PTY never sees a gap.
  let previous: Promise<void> = Promise.resolve();
  let failed = false;
  const disconnected = () => new NativeBridgeError("disconnected", "Native terminal is closed");
  return {
    send(frame) {
      if (closed || failed) return Promise.reject(disconnected());
      const bytes = Array.from(new Uint8Array(frame));
      const sent = previous.then(async () => {
        if (failed) throw disconnected();
        await invoke("terminal_send", { streamId, frame: bytes });
      });
      previous = sent.catch(() => {
        failed = true;
      });
      return sent;
    },
    async close() {
      if (closed) return;
      closed = true;
      await invoke("terminal_close", { streamId });
    },
  };
}

/** A Server the shell keeps, and whether this window shows it. */
export interface NativeServer {
  origin: string;
  current: boolean;
}

/** The Servers an installed app keeps, or `null` in a browser or without a native bridge. */
export async function nativeServers(): Promise<NativeServer[] | null> {
  const environment = await nativeEnvironment().catch(() => null);
  if (!environment) return null;
  const value = isTauri()
    ? await invoke<{ servers?: unknown }>("servers_list")
    : await capacitorNative.servers();
  if (!Array.isArray(value?.servers)) return null;
  return value.servers.filter(
    (server): server is NativeServer =>
      !!server &&
      typeof server === "object" &&
      typeof (server as NativeServer).origin === "string" &&
      typeof (server as NativeServer).current === "boolean",
  );
}

/** Memory and CPU of one of the Desktop WebView's own processes. */
export interface WebviewProcessMetric {
  pid: number;
  /** `webContent` or `gpu` on macOS; `browser`, `renderer`, `gpu`, `utility`… on Windows. */
  kind: string;
  residentBytes: number;
  /** Physical footprint on macOS, private bytes on Windows. */
  footprintBytes: number | null;
  /** CPU time per wall second since the previous call, or `null` on a process's first sample. */
  cpu: number | null;
}

/** The main window's WebView processes from a Desktop shell with `processMetricsV1`, or `null`
 * without one. */
export async function nativeWebviewProcessMetrics(): Promise<WebviewProcessMetric[] | null> {
  const environment = await nativeEnvironment().catch(() => null);
  if (!isTauri() || !environment?.capabilities.includes("processMetricsV1")) return null;
  const value = await invoke<unknown>("webview_process_metrics");
  if (!Array.isArray(value)) return null;
  return value.filter(
    (item): item is WebviewProcessMetric =>
      !!item &&
      typeof item === "object" &&
      Number.isInteger((item as WebviewProcessMetric).pid) &&
      typeof (item as WebviewProcessMetric).kind === "string" &&
      Number.isFinite((item as WebviewProcessMetric).residentBytes) &&
      ((item as WebviewProcessMetric).footprintBytes === null ||
        Number.isFinite((item as WebviewProcessMetric).footprintBytes)) &&
      ((item as WebviewProcessMetric).cpu === null ||
        Number.isFinite((item as WebviewProcessMetric).cpu)),
  );
}

/** What an installed app reports while it installs an update. On Windows the installer closes
 * the app after `installing`; on macOS the app restarts after `restarting`. Android reports
 * `permission` while the person allows installing in its settings, and `confirming` while the
 * system asks them to confirm; it ends the app when it replaces it after `installing`. */
export type AppUpdateEvent =
  | { type: "progress"; downloaded: number; total: number | null }
  | { type: "permission" }
  | { type: "installing" }
  | { type: "confirming" }
  | { type: "restarting" };

/** Why an app did not update: `unavailable`, `network`, `signature`, `permission`, `install`,
 * `busy`, `unsupported`, `denied` or `internal`; on Android also `checksum`, `blocked`,
 * `verification`, `aborted` and `storage`. */
export class AppUpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppUpdateError";
  }
}

function appUpdateError(reason: unknown) {
  if (reason && typeof reason === "object" && typeof (reason as AppUpdateError).code === "string")
    return new AppUpdateError(
      (reason as AppUpdateError).code,
      String((reason as AppUpdateError).message ?? ""),
    );
  return new AppUpdateError("internal", reason instanceof Error ? reason.message : String(reason));
}

/** Asks an app with `appUpdateV1` whether this page's Server has a newer release it can install:
 * its version, or `null` when there is none. */
export async function checkAppUpdate(): Promise<string | null> {
  const environment = await nativeEnvironment().catch(() => null);
  if (!environment?.capabilities.includes("appUpdateV1"))
    throw new AppUpdateError("unsupported", "This app cannot update itself");
  try {
    const found = isTauri()
      ? await invoke<{ version?: unknown } | null>("app_update_check")
      : await capacitorNative.appUpdateCheck();
    return typeof found?.version === "string" ? found.version : null;
  } catch (reason) {
    throw appUpdateError(reason);
  }
}

/** Downloads, verifies and installs the update `checkAppUpdate` found; the app then comes back
 * as the new version (on Android, from the notification the new version posts). */
export async function installAppUpdate(
  version: string,
  onEvent: (event: AppUpdateEvent) => void,
): Promise<void> {
  if (!isTauri()) {
    const listener = await capacitorNative.addListener("appUpdate", onEvent);
    try {
      await capacitorNative.appUpdateInstall({ version });
    } catch (reason) {
      throw appUpdateError(reason);
    } finally {
      await listener.remove();
    }
    return;
  }
  const events = new Channel<AppUpdateEvent>();
  events.onmessage = onEvent;
  try {
    await invoke("app_update_install", { version, onEvent: events });
  } catch (reason) {
    throw appUpdateError(reason);
  }
}

/** The key a Server seals Agent notification content to, from an app that reads sealed Push. */
export async function nativeNotificationKey(): Promise<string | null> {
  const environment = await nativeEnvironment().catch(() => null);
  if (!environment?.capabilities.includes("sealedPushV1")) return null;
  const { key } = await capacitorNative.notificationKey();
  return typeof key === "string" && /^[A-Za-z0-9_-]{100,2000}$/.test(key) ? key : null;
}

export type NativeDaemonChoice = Pick<
  import("./generated/v3-server-message.schema").DaemonProjection,
  "id" | "name" | "status" | "sleeping"
>;

export async function nativeDaemonPickerMode(): Promise<"web" | "native" | "update"> {
  if (!(isTauri() || Capacitor.isNativePlatform())) return "web";
  const environment = await nativeEnvironment();
  if (!environment?.capabilities.includes("sealedDaemonPickerV1")) return "update";
  return ((await nativeServers())?.length ?? 0) > 1 ? "native" : "web";
}

interface PickerAnchor {
  left: number;
  top: number;
  dark: boolean;
  language: string;
}

export async function openNativeDaemonPicker(
  daemonId: string | null,
  daemons: readonly NativeDaemonChoice[],
  button: HTMLElement,
): Promise<void> {
  // The overlay covers the same viewport, but can use a different CSS pixel scale.
  const { left, top } = button.getBoundingClientRect();
  const anchor = {
    left: left / window.innerWidth,
    top: top / window.innerHeight,
    dark: document.documentElement.classList.contains("dark"),
    language,
  };
  const entries = daemons.map(({ id, name, status, sleeping }) => ({ id, name, status, sleeping }));
  const request = { daemonId, daemons: entries, anchor };
  if (isTauri()) await invoke("daemon_picker_open", request);
  else await capacitorNative.daemonPickerOpen(request);
}

/** The app's hidden per-origin WebView can return only its own catalog. */
export async function submitNativeDaemonCatalog(daemons: readonly NativeDaemonChoice[] | null) {
  const entries =
    daemons?.map(({ id, name, status, sleeping }) => ({ id, name, status, sleeping })) ?? null;
  if (isTauri()) {
    await invoke("daemon_catalog_submit", { daemons: entries });
  } else {
    const bridge = (
      window as Window & {
        stoaDaemonCatalog?: { postMessage(message: string): void };
      }
    ).stoaDaemonCatalog;
    bridge?.postMessage(JSON.stringify(entries));
  }
}

export const NATIVE_DAEMON_SELECTION_EVENT = "stoa-native-daemon-selection";

export function nativeDaemonId(value: unknown): string | null {
  return typeof value === "string" && isOptionalUuid(value) ? value.toLowerCase() : null;
}

/** The native app puts a cross-Server choice in the fragment, outside the HTTP request. */
export function takeNativeLaunchDaemon(): string | null {
  const { pathname, search, hash } = window.location;
  if (pathname !== "/" || !hash.startsWith("#daemon=")) return null;
  const id = nativeDaemonId(hash.slice("#daemon=".length));
  if (id) window.history.replaceState(window.history.state, "", pathname + search);
  return id;
}

/** Opens the shell's own screen that lists its Servers and adds a Daemon. */
export async function openNativeServerList(): Promise<void> {
  if (isTauri()) await invoke("launcher_open");
  else await capacitorNative.launcherOpen();
}

/** Whether the person already confirmed, on the app's own screen, the invitation this page opens.
 * The app answers once, for the invitation it opened after that confirmation; a link alone, as a
 * browser or another app could hand over, is never confirmed. */
export async function takeNativeInvitationConfirmation(): Promise<boolean> {
  const environment = await nativeEnvironment().catch(() => null);
  if (!environment?.capabilities.includes("invitationConfirmV1")) return false;
  const value = isTauri()
    ? await invoke<{ confirmed?: unknown }>("invitation_confirmed")
    : await capacitorNative.invitationConfirmed();
  return value?.confirmed === true;
}

/** Whether an installed Stoa app shows this page, known before and without its handshake. */
export function inNativeShell(): boolean {
  return isTauri() || Capacitor.isNativePlatform();
}

function linkOpenError(cause: unknown) {
  const missing =
    cause === "NO_HANDLER" || (cause instanceof Error && cause.message === "NO_HANDLER");
  return new Error(text(missing ? "message.fileLinks.noApp" : "message.fileLinks.failed"), {
    cause,
  });
}

/** Only called by pressed device links. Background web requests never dispatch app protocols. */
export async function openAppLink(url: string): Promise<void> {
  const app = appAddress(url);
  if (!app) throw new NativeBridgeError("denied", text("message.fileLinks.blocked"));
  if (inNativeShell() && !(await nativeEnvironment())?.capabilities.includes("appLinkV1"))
    throw new NativeBridgeError("unsupported", text("native.errors.updateApp"));
  if (
    !/^tel:\+?[0-9().-]+$/i.test(app.href) &&
    !(await confirmDialog({
      title: text("message.fileLinks.appQuestion"),
      message: app.href,
      confirmLabel: text("message.fileLinks.openApp"),
    }))
  )
    return;
  try {
    if (isTauri()) await invoke("external_url_open", { url: app.href, appLink: true });
    else if (Capacitor.isNativePlatform()) await capacitorNative.openAppLink({ url: app.href });
    else window.open(app.href, "_blank", "noopener,noreferrer");
  } catch (error) {
    throw linkOpenError(error);
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  const parsed = new URL(url, window.location.href);
  if (!["http:", "https:", "mailto:"].includes(parsed.protocol))
    throw new NativeBridgeError("invalid", "Only web and mail links can be opened externally");
  if (isTauri()) {
    try {
      await invoke("external_url_open", { url: parsed.href });
    } catch (error) {
      throw linkOpenError(error);
    }
    return;
  }
  // A browser hands a mail address to its mail app without leaving the page or opening a tab.
  if (parsed.protocol === "mailto:" && !Capacitor.isNativePlatform()) {
    window.location.assign(parsed.href);
    return;
  }
  window.open(
    parsed.href,
    Capacitor.isNativePlatform() ? "_system" : "_blank",
    "noopener,noreferrer",
  );
}

let lifecycleInstallation: Promise<() => Promise<void>> | null = null;

export function installNativeLifecycle(): Promise<() => Promise<void>> {
  if (lifecycleInstallation) return lifecycleInstallation;
  lifecycleInstallation = installPlatformLifecycle().catch((error: unknown) => {
    lifecycleInstallation = null;
    throw error;
  });
  return lifecycleInstallation;
}

async function installPlatformLifecycle(): Promise<() => Promise<void>> {
  const environment = await nativeEnvironment();
  if (isTauri() && environment?.capabilities.includes("deepLinkV1")) {
    let disposed = false;
    const unlisten = await listen<string>("stoa-deep-link", (event) => {
      if (typeof event.payload === "string") publishDeepLink(event.payload, "appUrlOpen");
    });
    try {
      const launch = await invoke<string | null>("deep_link_take");
      if (!disposed && typeof launch === "string" && launch) publishDeepLink(launch, "launchUrl");
    } catch {
      // Older shells or non-main windows without deep_link_take still deliver live events.
    }
    return async () => {
      if (disposed) return;
      disposed = true;
      unlisten();
      lifecycleInstallation = null;
    };
  }
  if (environment?.platform !== "android" || !environment.capabilities.includes("lifecycleV1"))
    return async () => {
      lifecycleInstallation = null;
    };
  const listeners: PluginListenerHandle[] = [];
  let enabled = false;
  let disposed = false;
  let unsubscribeBack = () => {};
  const stopResync = resyncAndroidLifecycle();
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    unsubscribeBack();
    stopResync();
    try {
      // Restore the shell's OS default before removing the JS listener.
      if (enabled) await CapacitorApp.toggleBackButtonHandler({ enabled: false });
    } finally {
      await Promise.allSettled(listeners.map((listener) => listener.remove()));
      lifecycleInstallation = null;
    }
  };
  try {
    listeners.push(
      await CapacitorApp.addListener("appStateChange", ({ isActive }) =>
        publishLifecycle(isActive, "native"),
      ),
    );
    listeners.push(
      await CapacitorApp.addListener("backButton", () => {
        const handled = !window.dispatchEvent(
          new CustomEvent("stoa-native-back", { cancelable: true }),
        );
        // Only the app owns navigation. WebView history can contain stale settings,
        // login redirects or launch URLs and is not a safe workspace fallback.
        if (!handled)
          void CapacitorApp.minimizeApp().catch((reason: unknown) => {
            window.dispatchEvent(
              new CustomEvent("stoa-native-error", {
                detail: {
                  message:
                    reason instanceof Error ? reason.message : text("native.errors.minimizeFailed"),
                },
              }),
            );
          });
      }),
    );
    // The shipped shell disables this handler by default. Register JS first so enabling it never
    // leaves a window where the native callback swallows Back. The handler is on only while the
    // app has something to take Back (a layer, Settings or history); otherwise Android performs
    // Back itself, with its predictive back-to-home animation.
    const follow = async (present: boolean) => {
      if (disposed || present === enabled) return;
      enabled = present;
      await CapacitorApp.toggleBackButtonHandler({ enabled: present }).catch(() => {
        enabled = !present;
      });
    };
    unsubscribeBack = subscribeNativeBack((present) => void follow(present));
    await follow(hasNativeBack());
    if (environment.capabilities.includes("deepLinkV1")) {
      listeners.push(
        await CapacitorApp.addListener("appUrlOpen", ({ url }) =>
          publishDeepLink(url, "appUrlOpen"),
        ),
      );
      const launch = await CapacitorApp.getLaunchUrl();
      if (launch?.url) publishDeepLink(launch.url, "launchUrl");
    }
    return dispose;
  } catch (error) {
    await dispose();
    throw error;
  }
}

let lastLifecycle: { isActive: boolean; native: boolean } | null = null;
let nativeActiveAt = Number.NEGATIVE_INFINITY;

function publishLifecycle(isActive: boolean, source: "native" | "resync") {
  if (source === "native" && isActive) nativeActiveAt = performance.now();
  lastLifecycle = { isActive, native: source === "native" };
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive } }));
}

/** How long the native `active` event may trail a return before the resync counts as needed. */
const LIFECYCLE_EVENT_GRACE_MS = 2_000;

/**
 * Connections wait for Android's `active` event after a return to the foreground. An event that
 * never reaches the page, or one delivered out of order, would otherwise leave every control and
 * Agent connection suspended while the user looks at the app. Whenever the page is visible again,
 * gains focus or receives input, the native state is read directly, and input on a visible page is
 * itself proof of the foreground. `client.connection_gate` records each resync the native event
 * did not make redundant, and each return the browser reported as offline.
 */
function resyncAndroidLifecycle() {
  let visibleAt: number | null = document.visibilityState === "hidden" ? null : performance.now();
  let check: number | undefined;
  const suspended = () =>
    document.visibilityState !== "hidden" && lastLifecycle !== null && !lastLifecycle.isActive;
  const resume = (source: "visibility" | "focus" | "input" | "event") => {
    const resumedAt = performance.now();
    publishLifecycle(true, "resync");
    window.clearTimeout(check);
    check = window.setTimeout(() => {
      if (nativeActiveAt >= resumedAt) return;
      recordTelemetry("client.connection_gate", {
        durationMs: visibleAt === null ? 0 : resumedAt - visibleAt,
        tags: { reason: "nativeStale", source },
      });
    }, LIFECYCLE_EVENT_GRACE_MS);
  };
  const query = (source: "visibility" | "focus" | "event") => {
    if (!suspended()) return;
    void CapacitorApp.getState()
      .then(({ isActive }) => {
        if (isActive && suspended()) resume(source);
      })
      .catch(() => undefined);
  };
  const visibility = () => {
    if (document.visibilityState === "hidden") {
      visibleAt = null;
      return;
    }
    visibleAt = performance.now();
    if (navigator.onLine === false)
      recordTelemetry("client.connection_gate", {
        tags: { reason: "offline", source: "visibility" },
      });
    query("visibility");
  };
  const focus = () => query("focus");
  const input = () => {
    if (suspended()) resume("input");
  };
  // A late `inactive` from the trip to the background must not suspend a visible, active app.
  const lifecycle = (event: Event) => {
    if (!(event as CustomEvent<{ isActive: boolean }>).detail.isActive) query("event");
  };
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("focus", focus);
  window.addEventListener("pointerdown", input, { capture: true, passive: true });
  window.addEventListener("keydown", input, { capture: true });
  window.addEventListener("stoa-native-lifecycle", lifecycle);
  return () => {
    window.clearTimeout(check);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("focus", focus);
    window.removeEventListener("pointerdown", input, { capture: true });
    window.removeEventListener("keydown", input, { capture: true });
    window.removeEventListener("stoa-native-lifecycle", lifecycle);
  };
}

let darkImageViewers = 0;

/** The black image backdrop extends under Android's transparent system bars.
 * Release the override on close or unmount, using the then-current document theme. */
export function holdImageViewerBars(): () => void {
  if (++darkImageViewers === 1) applyNativeSystemBarsTheme(true);
  return () => {
    if (--darkImageViewers === 0)
      applyNativeSystemBarsTheme(document.documentElement.classList.contains("dark"));
  };
}

/**
 * Android draws the status and navigation bar icons from the system appearance, so an app theme that
 * differs from it leaves dark icons on a dark app or light ones on a light app. From Android 15 the
 * bars are transparent over the page, which paints the window tone under them, and the icons follow
 * the app's theme instead. Older versions keep a bar color of their own, so their icons stay as the
 * system chose them.
 */
export function applyNativeSystemBarsTheme(dark: boolean): void {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return;
  const version = Number(/Android (\d+)/.exec(navigator.userAgent)?.[1] ?? 0);
  if (version < 15) return;
  void SystemBars.setStyle({
    style: dark || darkImageViewers > 0 ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
  });
}

/**
 * Gives the Desktop window the account's appearance, so the traffic lights, AppKit menus and
 * scrollers and the window color behind the page match the app rather than the system. "system"
 * hands the appearance back to the system.
 */
export function applyNativeWindowTheme(preference: "system" | "light" | "dark"): void {
  if (!isTauri()) return;
  void getCurrentWindow().setTheme(preference === "system" ? null : preference);
}

export type HapticKind = "longPress" | "toggle";

/**
 * Android's own feedback for a gesture that commits something: a long press that lifts a row, a
 * switch that flips.
 */
export function nativeHaptic(kind: HapticKind): void {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return;
  void capacitorNative.haptic({ kind }).catch(() => {
    /* Feedback is best effort; it never blocks the gesture. */
  });
}

/** Best-effort feedback: unavailable hardware must never block input. */
export function terminalKeyHaptic(): void {
  const vibrate = () => {
    try {
      navigator.vibrate?.(8);
    } catch {
      /* Browser policy may disable vibration. */
    }
  };
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") {
    vibrate();
    return;
  }
  void capacitorNative.keyboardHaptic().catch(vibrate);
}

export interface NativeAgentStream {
  send(text: string): Promise<void>;
  close(): Promise<void>;
}
export async function openNativeAgent(
  daemonId: string,
  port: number,
  onMessage: (text: string) => void,
  onClosed: () => void,
): Promise<NativeAgentStream | null> {
  const environment = await nativeEnvironment();
  if (
    !isTauri() ||
    !environment?.capabilities.includes("agentLoopbackV1") ||
    environment.localDaemonId !== daemonId
  )
    return null;
  const events = new Channel<{ type: "message"; text: string } | { type: "closed" }>();
  events.onmessage = (event) => {
    if (event.type === "message") onMessage(event.text);
    else onClosed();
  };
  const streamId = await invoke<string>("agent_open", {
    request: { daemonId, port },
    onEvent: events,
  });
  let closed = false;
  return {
    async send(text) {
      if (closed) throw new Error("Native Agent stream closed");
      await invoke("agent_send", { streamId, text });
    },
    async close() {
      if (closed) return;
      closed = true;
      await invoke("agent_close", { streamId });
    },
  };
}

/** Whether this Desktop app can open files of `daemonId`'s Host: it must be this computer. */
export async function canOpenHostFiles(daemonId: string | undefined): Promise<boolean> {
  if (!daemonId || !isTauri()) return false;
  const environment = await nativeEnvironment().catch(() => null);
  return (
    !!environment?.capabilities.includes("fileOpenV1") && environment.localDaemonId === daemonId
  );
}

/** Opens a file of this computer's Host with its default app, or shows it in the file manager.
 * The Desktop app reveals executables and scripts instead of opening them. */
export async function openHostFile(request: {
  cwd?: string;
  path: string;
  reveal: boolean;
}): Promise<"opened" | "revealed"> {
  return await invoke<"opened" | "revealed">("host_file_open", { request });
}

/** Whether this page is running inside the Stoa Desktop shell (Tauri). */
export function isDesktopShell(): boolean {
  return isTauri();
}

/** Whether this Desktop app can stream local media directly from `daemonId`'s Host disk. */
export async function canStreamLocalHostMedia(daemonId: string | undefined): Promise<boolean> {
  if (!daemonId || !isTauri()) return false;
  const environment = await nativeEnvironment().catch(() => null);
  return (
    (!!environment?.capabilities.includes("localPreviewV1") ||
      !!environment?.capabilities.includes("localMediaV1")) &&
    environment.localDaemonId === daemonId
  );
}

/** Maximum image size served directly by Desktop's `stoa-media` protocol without Range reads. */
export const LOCAL_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
/** Bounded per-IPC read size for local PDF range reads (stays well within Desktop's 2 MiB cap). */
export const LOCAL_PREVIEW_READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Synchronous check using the already-resolved native handshake: true when this Desktop app
 * advertises `localPreviewV1` for `daemonId`.
 */
export function hasLocalPreviewForDaemon(daemonId: string | undefined): boolean {
  return (
    !!daemonId &&
    isTauri() &&
    !!resolvedEnvironment?.capabilities.includes("localPreviewV1") &&
    resolvedEnvironment.localDaemonId === daemonId
  );
}

/**
 * Whether this Desktop app can stream local images and read local PDF ranges directly from
 * `daemonId`'s Host disk (requires `localPreviewV1`, which also covers media).
 */
export async function canStreamLocalHostPreview(daemonId: string | undefined): Promise<boolean> {
  if (!daemonId || !isTauri()) return false;
  const environment = await nativeEnvironment().catch(() => null);
  return (
    !!environment?.capabilities.includes("localPreviewV1") && environment.localDaemonId === daemonId
  );
}

export interface LocalHostMediaHandle {
  token: string;
  url: string;
  size?: number;
}

/** Opens a direct preview handle for a playable media, image or PDF file on this computer's Host. */
export async function openLocalHostMedia(request: {
  cwd?: string;
  path: string;
}): Promise<LocalHostMediaHandle> {
  return await invoke<LocalHostMediaHandle>("host_media_open", { request });
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Reads an exact `[start, end)` byte range from an open local PDF handle over Tauri IPC.
 * Coalesced PDF.js requests larger than `LOCAL_PREVIEW_READ_CHUNK_BYTES` are split into bounded
 * sequential base64 IPC reads so they never exceed Desktop's per-read limit or trigger JSON
 * number-array serialization under `postMessage` fallback.
 */
export async function readLocalHostMediaRange(request: {
  token: string;
  start: number;
  end: number;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const { token, start, end, signal } = request;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const total = end - start;
  if (total <= 0) return new Uint8Array(0);
  if (total <= LOCAL_PREVIEW_READ_CHUNK_BYTES) {
    const encoded = await invoke<string>("host_media_read", {
      request: { token, start, end },
    });
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const chunk = base64ToBytes(encoded);
    if (chunk.byteLength !== total) throw new Error(text("keys.preview.interrupted"));
    return chunk;
  }
  const combined = new Uint8Array(total);
  let offset = start;
  while (offset < end) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const chunkEnd = Math.min(end, offset + LOCAL_PREVIEW_READ_CHUNK_BYTES);
    const encoded = await invoke<string>("host_media_read", {
      request: { token, start: offset, end: chunkEnd },
    });
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const chunk = base64ToBytes(encoded);
    if (chunk.byteLength !== chunkEnd - offset) throw new Error(text("keys.preview.interrupted"));
    combined.set(chunk, offset - start);
    offset = chunkEnd;
  }
  return combined;
}

/** Releases a previously opened direct preview handle on this Desktop app. */
export async function closeLocalHostMedia(token: string): Promise<void> {
  await invoke("host_media_close", { token });
}

/** The file manager's name on this Desktop app, or null when it cannot open Host files. */
export async function localFileManager(): Promise<string | null> {
  if (!isTauri()) return null;
  const environment = await nativeEnvironment().catch(() => null);
  return fileManagerForEnvironment(environment);
}

export function fileManagerForEnvironment(environment: NativeEnvironment | null | undefined) {
  if (!environment?.capabilities.includes("fileOpenV1")) return null;
  return environment.platform === "macos" ? "Finder" : text("native.fileManager");
}

/** Hands a download to Android's download manager, which shows progress and resumes it. */
export async function startAndroidDownload(request: {
  url: string;
  fileName: string;
  mimeType?: string;
  key?: string;
}): Promise<AndroidDownload> {
  const result = await capacitorNative.download(request);
  if (typeof result?.id !== "string" || typeof result.status !== "number")
    throw new NativeBridgeError("invalid", "Android download reply is invalid");
  return result;
}

/** Saves an image already loaded by the WebView, without an HTTP download session. */
export async function saveAndroidImage(image: Blob, fileName: string) {
  await capacitorNative.saveImage({
    fileName,
    mimeType: image.type.split(";", 1)[0] ?? "",
    data: bytesToBase64(await image.arrayBuffer()),
  });
}

/** Starts listening for the Desktop app to finish saving `url`; `finished` settles with whether
 * it succeeded. Listen before starting the download so a fast one is not missed. `finished` stays
 * wrapped: an async function returning it bare would wait for the download that has not started. */
export async function watchDesktopDownload(
  url: string,
  timeoutMs?: number,
): Promise<{ finished: Promise<boolean> }> {
  let settle!: (success: boolean) => void;
  const finished = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  const finish = (success: boolean) => {
    window.clearTimeout(timeout);
    unlisten();
    settle(success);
  };
  const unlisten = await listen<{ url: string; success: boolean }>(
    "stoa-download-finished",
    (event) => {
      if (event.payload.url === url) finish(event.payload.success);
    },
  );
  const timeout =
    timeoutMs === undefined ? undefined : window.setTimeout(() => finish(false), timeoutMs);
  return { finished };
}

export interface AndroidDownload {
  shellVersion?: string;
  reused?: boolean;
  key?: string;
  network?: string;
  vpn?: boolean;
  validated?: boolean;
  metered?: boolean;
  restrictBackground?: number;
  id: string;
  url: string;
  fileName: string;
  createdAt: number;
  status: number;
  reason: number;
  bytes: number;
  total: number;
}
export const androidDownloads = () => capacitorNative.downloads();
export const cancelAndroidDownload = (id: string) => capacitorNative.cancelDownload({ id });

export const dismissAndroidDownload = (id: string) => capacitorNative.dismissDownload({ id });
