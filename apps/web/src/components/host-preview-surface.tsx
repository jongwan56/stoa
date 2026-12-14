import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { type Accessor, type Child, effect, onCleanup, Show, signal, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";
import { Hint } from "@/ui/hint";
import { IconButton } from "@/ui/icon-button";
import { ArrowLeft, ArrowRight, ExternalLink, LockOpen, RotateCw } from "@/ui/icons";
import { Input } from "@/ui/input";
import { surfaceActive } from "@/ui/surface";
import { ApiError, api, type HostPreviewSession } from "../api";
import {
  browserLaunchAddresses,
  browserResumeAddress,
  browserWebAddress,
} from "../browser-address";
import { UNENCRYPTED_LABEL, UnencryptedNote } from "../e2e/disclosure";
import {
  compactLoopbackLabel,
  hostOnThisComputer,
  hostPreviewInputError,
  isHostLoopbackUrl,
  isLoopbackAddress,
  normalizeHostPreviewInput,
  openHostPreviewSession,
  parseWebAddress,
} from "../host-preview";
import { htmlBrowserAddress } from "../html-file-target";
import { nativeBack } from "../native-back";
import { nativeEnvironment, openExternalUrl } from "../native-bridge";
import { nativeBrowserPane } from "../native-browser-pane";
import { messageOf } from "../workspace-shell/error-message";
import { HtmlPreviewDocument } from "./html-preview-document";

const PREVIEW_EXCEPTION_ACK = "stoa.hostPreviewE2eNotice";
const PREVIEW_EXCEPTION = text("previews.web.serverCanRead");

function previewUrl(session: HostPreviewSession, address: string): string {
  const target = new URL(address);
  const primary = new URL(session.address).port;
  const prefix = target.port === primary ? "" : `/_stoa/p/${target.port || "80"}`;
  return `${session.origin}${prefix}${target.pathname}${target.search}${target.hash}`;
}

function originalAddress(session: HostPreviewSession, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== session.origin) return null;
  let port = new URL(session.address).port || "80";
  let path = url.pathname;
  if (path.startsWith("/_stoa/")) {
    const secondary = /^\/_stoa\/p\/(\d{1,5})(\/.*)?$/.exec(path);
    if (!secondary?.[1]) return null;
    port = secondary[1];
    path = secondary[2] ?? "/";
  }
  return normalizeHostPreviewInput(`http://localhost:${port}${path}${url.search}${url.hash}`);
}

function displayAddress(address: string): string {
  if (address === "about:blank") return "";
  return (
    htmlBrowserAddress(address) ??
    (isHostLoopbackUrl(address) ? compactLoopbackLabel(address) : address)
  );
}

export function HostPreviewSurface(props: {
  address: string;
  paneId?: string;
  daemonId: Accessor<string>;
  hostName: Accessor<string | undefined>;
  online: Accessor<boolean>;
  embedded: Accessor<boolean>;
  previewApi?: Pick<
    typeof api,
    "previewAddress" | "savePreviewAddress" | "openHostPreview" | "closeHostPreview"
  >;
  onNativeFocus?(): void;
  files?: { cwd: string; client: StoaDaemonClient; openSource(path: string): Promise<void> };
}): Child {
  const previewApi = props.previewApi ?? api;
  const active = surfaceActive();
  const visible = signal(!document.hidden);
  const updateVisibility = () => visible.set(!document.hidden);
  document.addEventListener("visibilitychange", updateVisibility);
  const files = props.files;
  const launchAddress = props.paneId ? browserLaunchAddresses.get(props.paneId) : undefined;
  if (launchAddress && props.paneId) browserLaunchAddresses.delete(props.paneId);
  const initialAddress = launchAddress ?? props.address;
  const input = signal(displayAddress(initialAddress));
  const current = signal(initialAddress);
  const htmlPath = () => (files ? htmlBrowserAddress(current()) : null);
  const native = signal<boolean | null>(props.paneId ? null : false);
  const canBrowse = () =>
    native() === true ||
    (props.embedded() && (isHostLoopbackUrl(current()) || current() === "about:blank"));
  const needsHost = () => Boolean(htmlPath()) || isHostLoopbackUrl(current());
  const available = () => !needsHost() || props.online();
  const revision = signal(0);
  const error = signal<string | null>(null);
  const pending = signal(false);
  const externalPreview = signal<string | null>(null);
  const restored = signal(Boolean(launchAddress) || !props.paneId);
  const syncError = signal<string | null>(null);
  const retryRead = signal(0);
  const session = signal<HostPreviewSession | null>(null);
  const history = signal(
    initialAddress === "about:blank"
      ? { entries: [] as string[], index: -1 }
      : { entries: [initialAddress], index: 0 },
  );
  let frame: HTMLIFrameElement | undefined;
  let request = 0;
  let attempted = false;
  let frameReady = false;
  let replaceNextLocation = true;
  let resumedAddress: string | undefined;
  let resumingPublicAddress = false;
  let addressVersion = 0;
  let loadVersion = 0;
  let skipFirstRestore = Boolean(launchAddress);
  let readFailed = false;
  let syncSupported: boolean | undefined;
  let lastSaved = props.address;
  let queuedAddress: string | undefined;
  let savingAddress = false;
  let closed = false;

  if (props.paneId)
    void nativeEnvironment()
      .then((shell) => {
        if (!closed) native.set(Boolean(shell?.capabilities.includes("browserPaneV1")));
      })
      .catch(() => {
        if (!closed) native.set(false);
      });

  const browser = nativeBrowserPane(
    props.paneId,
    () => native() === true,
    () =>
      active() &&
      available() &&
      !pending() &&
      (!isHostLoopbackUrl(current()) || Boolean(session())),
    (url) => {
      if (untrack(htmlPath)) return;
      const remote = browserWebAddress(url);
      if (!remote) return;
      const preview = untrack(session);
      if (preview && remote.origin === preview.origin) {
        const address = originalAddress(preview, url);
        if (!address) return;
        frameReady = true;
        selectAddress(address, replaceNextLocation);
      } else {
        if (isLoopbackAddress(remote)) return;
        selectAddress(remote.href, replaceNextLocation, !resumingPublicAddress);
      }
      replaceNextLocation = false;
      resumingPublicAddress = false;
      error.set(null);
    },
    error.set,
    props.onNativeFocus,
  );

  function resumeAddress(address: string): string | null {
    return (
      normalizeHostPreviewInput(address) ??
      (files ? htmlBrowserAddress(address) : null) ??
      browserResumeAddress(address)
    );
  }

  if (launchAddress) void saveAddress(launchAddress);

  effect(() => {
    retryRead();
    const pane = props.paneId;
    const isActive = active() && visible();
    const online = props.online();
    const load = ++loadVersion;
    if (!pane || !isActive || !online) return;
    readFailed = false;
    const version = addressVersion;
    const finish = () => {
      if (!closed && load === loadVersion) restored.set(true);
    };
    void previewApi
      .previewAddress(untrack(props.daemonId), pane)
      .then(({ address, supported }) => {
        if (closed || load !== loadVersion) return;
        syncSupported = supported;
        syncError.set(null);
        const localLaunch = skipFirstRestore;
        skipFirstRestore = false;
        if (localLaunch || savingAddress || queuedAddress || version !== addressVersion) {
          void flushAddress();
          return;
        }
        const saved = address && resumeAddress(address);
        if (!saved || saved === lastSaved) return;
        if (input.peek() !== displayAddress(current.peek())) return;
        lastSaved = saved;
        if (saved === resumeAddress(current.peek())) return;
        if (!isHostLoopbackUrl(saved)) {
          ++request;
          clearSession();
          pending.set(false);
        }
        attempted = false;
        resumedAddress = saved;
        input.set(displayAddress(saved));
        history.set({ entries: [saved], index: 0 });
        current.set(saved);
      })
      .catch(() => {
        if (!closed && load === loadVersion) {
          readFailed = true;
          syncError.set(text("previews.web.lastAddressReadFailed"));
        }
      })
      .finally(finish);
  });

  function saveAddress(address: string) {
    const saved = resumeAddress(address);
    if (!props.paneId || syncSupported === false || !saved) return;
    queuedAddress = saved;
    if (readFailed && syncSupported === undefined) retryRead.update((value) => value + 1);
    return flushAddress();
  }

  async function flushAddress() {
    const pane = props.paneId;
    if (!pane || savingAddress || !untrack(props.online)) return;
    if (syncSupported === false) {
      queuedAddress = undefined;
      return;
    }
    if (syncSupported !== true) return;
    savingAddress = true;
    try {
      while (queuedAddress !== undefined && untrack(props.online)) {
        const next = queuedAddress;
        queuedAddress = undefined;
        if (next === lastSaved) continue;
        try {
          await previewApi.savePreviewAddress(untrack(props.daemonId), pane, next);
          lastSaved = next;
          addressVersion++;
          syncSupported = true;
          if (!closed) syncError.set(null);
        } catch {
          queuedAddress ??= next;
          if (!closed) syncError.set(text("previews.web.addressSaveFailed"));
          break;
        }
      }
    } finally {
      savingAddress = false;
    }
  }

  function clearSession() {
    const previous = untrack(session);
    session.set(null);
    if (previous)
      void previewApi.closeHostPreview(untrack(props.daemonId), previous.id).catch(() => {});
  }

  onCleanup(() => {
    document.removeEventListener("visibilitychange", updateVisibility);
    closed = true;
    ++request;
    clearSession();
  });

  function showAddress(address: string, persist = true) {
    if (resumeAddress(address) !== resumeAddress(current.peek())) addressVersion++;
    if (untrack(input) === displayAddress(untrack(current))) input.set(displayAddress(address));
    current.set(address);
    if (persist) void saveAddress(address);
  }

  function selectAddress(address: string, replace = false, persist = true) {
    const { entries, index } = untrack(history);
    if (entries[index] !== address) {
      history.set(
        replace
          ? { entries: entries.map((item, i) => (i === index ? address : item)), index }
          : { entries: [...entries.slice(0, index + 1), address], index: index + 1 },
      );
    }
    showAddress(address, persist);
  }

  async function openFrame(address: string) {
    attempted = true;
    const ticket = ++request;
    frameReady = false;
    replaceNextLocation = true;
    clearSession();
    pending.set(true);
    error.set(null);
    const daemon = untrack(props.daemonId);
    try {
      const inNativeView = untrack(native) === true;
      const opened = await previewApi.openHostPreview(daemon, address, !inNativeView, inNativeView);
      if (ticket !== request) {
        void previewApi.closeHostPreview(daemon, opened.id).catch(() => {});
        return;
      }
      session.set(opened);
      if (inNativeView) await browser.navigate(opened.url);
    } catch (reason) {
      if (ticket === request) {
        clearSession();
        error.set(messageOf(reason));
      }
    } finally {
      if (ticket === request) pending.set(false);
    }
  }

  effect(() => {
    const address = current();
    if (
      active() &&
      restored() &&
      native() !== null &&
      canBrowse() &&
      available() &&
      !attempted &&
      !untrack(htmlPath) &&
      address !== "about:blank"
    ) {
      if (isHostLoopbackUrl(address) || native() === true) {
        attempted = true;
        untrack(() => navigate(address, address === resumedAddress));
      }
    }
  });

  function navigate(address: string, resuming = false) {
    error.set(null);
    resumedAddress = undefined;
    resumingPublicAddress = resuming && !isHostLoopbackUrl(address);
    if (untrack(htmlPath)) {
      ++request;
      clearSession();
      pending.set(false);
      revision.set(revision.peek() + 1);
      return;
    }
    if (!isHostLoopbackUrl(address)) {
      ++request;
      clearSession();
      pending.set(false);
      replaceNextLocation = true;
      if (untrack(native) && address !== "about:blank")
        void browser.navigate(address).catch((reason) => error.set(messageOf(reason)));
      return;
    }
    if (!untrack(props.online)) {
      error.set(text("previews.web.hostUnreachable"));
      return;
    }
    const preview = untrack(session);
    if (preview && frameReady && (frame?.contentWindow || untrack(native))) {
      replaceNextLocation = true;
      const location = previewUrl(preview, address);
      if (untrack(native))
        void browser.navigate(location).catch((reason) => error.set(messageOf(reason)));
      else frame?.contentWindow?.location.replace(location);
    } else {
      void openFrame(address);
    }
  }

  async function reloadFrame() {
    const address = untrack(current);
    if (!isHostLoopbackUrl(address)) {
      navigate(address);
      return;
    }
    const preview = untrack(session);
    if (!preview || !frameReady) {
      await openFrame(address);
      return;
    }
    const ticket = request;
    pending.set(true);
    error.set(null);
    try {
      await api.hostPreviewStatus(untrack(props.daemonId), preview.id);
      if (ticket === request) navigate(address);
    } catch (reason) {
      if (ticket !== request) return;
      if (reason instanceof ApiError && reason.status === 404) await openFrame(address);
      else error.set(messageOf(reason));
    } finally {
      if (ticket === request) pending.set(false);
    }
  }

  function move(delta: number) {
    const { entries, index } = untrack(history);
    const address = entries[index + delta];
    if (!address) return;
    history.set({ entries, index: index + delta });
    input.set(displayAddress(address));
    showAddress(address);
    navigate(address);
  }

  nativeBack({
    enabled: () =>
      native() === true &&
      document.documentElement.dataset.nativePlatform === "android" &&
      active() &&
      history().index > 0,
    priority: 5,
    available: () => true,
    dismiss: () => move(-1),
  });

  const handleFrameMessage = (event: MessageEvent) => {
    const preview = untrack(session);
    if (
      !preview ||
      !frame ||
      event.origin !== preview.origin ||
      event.source !== frame.contentWindow
    )
      return;
    const data = event.data;
    if (data?.type === "stoa:preview-ready") {
      frameReady = true;
      return;
    }
    if (data?.type !== "stoa:preview-location" || typeof data.url !== "string") return;
    const address = originalAddress(preview, data.url);
    if (!address) return;
    // Redirects during a toolbar navigation replace its entry. In-page navigations add one.
    selectAddress(address, replaceNextLocation || data.replace === true);
    replaceNextLocation = false;
  };
  window.addEventListener("message", handleFrameMessage);
  onCleanup(() => window.removeEventListener("message", handleFrameMessage));

  async function openOutside(address: string) {
    error.set(null);
    try {
      // This computer's own Host is reached at its address as it is, without the gateway.
      if (isHostLoopbackUrl(address) && !hostOnThisComputer(untrack(props.daemonId))) {
        if (localStorage.getItem(PREVIEW_EXCEPTION_ACK) !== "1") {
          externalPreview.set(address);
          return;
        }
        await openHostPreviewSession(untrack(props.daemonId), address);
      } else {
        await openExternalUrl(address);
      }
      input.set(displayAddress(untrack(current)));
    } catch (reason) {
      error.set(messageOf(reason));
    }
  }

  const openExternal = () => openOutside(untrack(current));
  async function submit() {
    const raw = untrack(input);
    const file = props.files && htmlBrowserAddress(raw);
    const address = file || normalizeHostPreviewInput(raw);
    if (address) {
      addressVersion++;
      attempted = true;
      restored.set(true);
      if (!file && untrack(native) !== true && !untrack(props.embedded)) {
        await openOutside(address);
        return;
      }
      selectAddress(address);
      input.set(displayAddress(address));
      navigate(address);
      return;
    }
    const publicUrl = untrack(native) ? browserWebAddress(raw) : parseWebAddress(raw);
    if (publicUrl && !publicUrl.username && !publicUrl.password && !isLoopbackAddress(publicUrl)) {
      if (untrack(native)) {
        addressVersion++;
        attempted = true;
        restored.set(true);
        selectAddress(publicUrl.href);
        input.set(displayAddress(publicUrl.href));
        navigate(publicUrl.href);
        return;
      }
      try {
        await openExternalUrl(publicUrl.href);
        input.set(displayAddress(untrack(current)));
        error.set(null);
      } catch (reason) {
        error.set(messageOf(reason));
      }
      return;
    }
    error.set(hostPreviewInputError(raw));
  }

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <Show
        when={() => native() !== null && (restored() || !props.online())}
        fallback={
          <p role="status" class="m-auto p-3 text-control text-muted-foreground">
            {text("previews.web.loadingLastAddress")}
          </p>
        }
      >
        <Show
          when={() => Boolean(htmlPath()) || canBrowse()}
          fallback={
            <div class="m-auto flex flex-col items-center gap-3 p-4 text-center">
              <p class="text-caption text-muted-foreground">{() => props.hostName() ?? "Host"}</p>
              <p class="break-all font-mono text-code">{() => displayAddress(current())}</p>
              <Show when={() => isHostLoopbackUrl(current())}>
                <UnencryptedNote>{PREVIEW_EXCEPTION}</UnencryptedNote>
              </Show>
              <Show
                when={() => current() !== "about:blank"}
                fallback={<p class="text-caption">{text("previews.web.browserInApp")}</p>}
              >
                <Button disabled={() => !available()} onClick={() => void openExternal()}>
                  <ExternalLink /> {text("previews.web.openNewTab")}
                </Button>
              </Show>
            </div>
          }
        >
          <form
            class="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border p-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <IconButton
              type="button"
              label={text("previews.web.back")}
              tooltip={!untrack(native)}
              disabled={() => !available() || pending() || history().index <= 0}
              onClick={() => move(-1)}
            >
              <ArrowLeft />
            </IconButton>
            <IconButton
              type="button"
              label={text("previews.web.forward")}
              tooltip={!untrack(native)}
              disabled={() =>
                !available() || pending() || history().index + 1 >= history().entries.length
              }
              onClick={() => move(1)}
            >
              <ArrowRight />
            </IconButton>
            <IconButton
              type="button"
              label={text("previews.web.reload")}
              tooltip={!untrack(native)}
              disabled={() => !available() || pending() || current() === "about:blank"}
              onClick={() => void reloadFrame()}
            >
              <RotateCw />
            </IconButton>
            <Show when={needsHost}>
              <Hint text={props.hostName}>
                {(trigger) => (
                  <span
                    {...trigger}
                    class="max-w-24 truncate px-1 text-caption text-muted-foreground"
                  >
                    {() => props.hostName() ?? "Host"}
                  </span>
                )}
              </Hint>
            </Show>
            <Input
              data-slot="browser-address"
              aria-label={text("previews.web.address")}
              value={input}
              inputMode="url"
              autocomplete="off"
              spellcheck={false}
              disabled={pending}
              placeholder={text("previews.web.addressPlaceholder")}
              onInput={(event) => input.set(event.currentTarget.value)}
              class="min-w-24 flex-1 font-mono text-code"
            />
            <Show when={() => isHostLoopbackUrl(current())}>
              <Hint text={PREVIEW_EXCEPTION}>
                {(trigger) => (
                  <span
                    {...trigger}
                    role="img"
                    aria-label={UNENCRYPTED_LABEL}
                    class="flex shrink-0 px-1 text-muted-foreground"
                  >
                    <LockOpen class="size-4" />
                  </span>
                )}
              </Hint>
            </Show>
            <Show
              when={htmlPath}
              fallback={
                <IconButton
                  type="button"
                  label={text("previews.links.openExternal")}
                  tooltip={!untrack(native)}
                  disabled={() => !available() || current() === "about:blank"}
                  onClick={() => void openExternal()}
                >
                  <ExternalLink />
                </IconButton>
              }
            >
              {(path) => (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  touch="grow"
                  onClick={() =>
                    void props.files
                      ?.openSource(path())
                      .catch((reason) => error.set(messageOf(reason)))
                  }
                >
                  {text("previews.links.openSource")}
                </Button>
              )}
            </Show>
          </form>
          {files ? (
            <Show when={() => (restored() ? htmlPath() : null)}>
              {(path) => (
                <HtmlPreviewDocument
                  path={path}
                  revision={revision}
                  cwd={files.cwd}
                  client={files.client}
                  nativePreview={
                    untrack(native) ? { show: browser.html, anchor: browser.anchor.set } : undefined
                  }
                />
              )}
            </Show>
          ) : null}
          <Show when={() => native() === true && !htmlPath() && current() !== "about:blank"}>
            <div
              data-slot="native-browser-viewport"
              class="flex min-h-0 w-full flex-1 items-center justify-center bg-white"
              ref={(element) => browser.anchor.set(element)}
            ></div>
          </Show>
          <Show when={() => current() === "about:blank"}>
            <p class="m-auto text-control text-muted-foreground">
              {text("previews.web.enterAddress")}
            </p>
          </Show>
          <Show when={() => native() === false && session()}>
            <iframe
              ref={(element) => {
                frame = element;
              }}
              title={text("previews.web.frameTitle")}
              class={() =>
                `min-h-0 w-full flex-1 border-0 bg-white ${props.online() ? "" : "hidden"}`
              }
              sandbox={"allow-scripts allow-same-origin allow-forms" as unknown as DOMTokenList}
              referrerPolicy="no-referrer"
              src={() => session()?.url ?? "about:blank"}
            />
          </Show>
          <Show when={pending}>
            <p role="status" class="m-auto p-3 text-control text-muted-foreground">
              {text("previews.web.connecting")}
            </p>
          </Show>
        </Show>
        <Show when={() => needsHost() && !props.online()}>
          <p role="status" class="m-auto p-3 text-control text-muted-foreground">
            {text("previews.web.hostUnreachable")}
          </p>
        </Show>
      </Show>
      <AlertDialog
        open={() => Boolean(externalPreview())}
        onOpenChange={(opened) => {
          if (!opened) externalPreview.set(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>{text("previews.web.openExternalTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{PREVIEW_EXCEPTION}</AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>{text("previews.web.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const address = untrack(externalPreview);
                if (!address) return;
                localStorage.setItem(PREVIEW_EXCEPTION_ACK, "1");
                externalPreview.set(null);
                void openOutside(address);
              }}
            >
              {text("previews.web.open")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Show when={syncError}>
        <p role="status" class="p-3 text-caption text-muted-foreground">
          {syncError}
        </p>
      </Show>
      <Show when={error}>
        <Alert class="m-3">{error}</Alert>
      </Show>
    </div>
  );
}
