import {
  type Accessor,
  type Child,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { ENROLLMENT_LABELS } from "@/lib/app-labels";
import { Alert } from "@/ui/alert";
import { mutationActivity } from "@/ui/app-context";
import { Button } from "@/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { ChevronDown, CloudOff, FolderPlus, LoaderCircle, Server } from "@/ui/icons";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { ApiError, api } from "../api";
import { shortcutNames } from "../app-shortcuts";
import { SIDEBAR_COLLAPSED_KEY, SIDEBAR_WIDTH_KEY } from "../browser-storage";
import { BrandMark } from "../components/brand-mark";
import { DelayedSpinner } from "../components/delayed-spinner";
import { FormField } from "../components/form-field";
import { HostInstallGuide } from "../components/host-install-guide";
import { type Bytes, exactLength, fromBase64url } from "../e2e/bytes";
import {
  finishPendingPair,
  isPermanentRegistrationFailure,
  isTransientEnrollmentFailure,
  keyInvitationAttempted,
  preserveEnrollmentNotice,
  previewKeyInvitation,
  redeemKeyInvitation,
  resumeRegistrationScreen,
} from "../e2e/enrollment";
import { eventWork } from "../e2e/key-events";
import { watchPairHost } from "../e2e/pair-control";
import type { AccessInvitePreview, AppHandoff } from "../generated/v3-http-api.schema";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import {
  inNativeShell,
  nativeEnvironment,
  openNativeServerList,
  takeNativeInvitationConfirmation,
} from "../native-bridge";
import {
  appOpenPaneLink,
  canonicalOpenPanePath,
  paneIdFromOpenLocation,
  peekPendingDeepLink,
  safeReturnPath,
} from "./deep-links";
import { messageOf } from "./error-message";

/** The Server's answer to repeated failed attempts (HTTP 429), with the wait it asked for. */
export function attemptWaitMessage(action: string, seconds?: number) {
  if (!seconds) return text("shell.attempts.tooMany", { action });
  if (seconds < 60) return text("shell.attempts.waitSeconds", { action, count: seconds });
  const minutes = Math.floor(seconds / 60);
  return seconds % 60
    ? text("shell.attempts.waitMinutesSeconds", { action, minutes, seconds: seconds % 60 })
    : text("shell.attempts.waitMinutes", { action, minutes });
}

/** Match the Server's ASCII-only normalization before checking the issued-code format. */
function normalizeInvitationCode(value: string): string | null {
  const compact = value.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return /^[A-HJ-NP-Z2-9]{10}$/.test(compact) ? `${compact.slice(0, 5)}-${compact.slice(5)}` : null;
}

/** The path of the App Link origin where Android receives another Server's invitation
 * (`appInvitationLink`). */
export const APP_INVITATION_PATH = "/invite";

/**
 * The link that hands an invitation, its secret in the fragment, to the installed app of this
 * Server's distribution on this device, or null where no app can take it
 * (docs/security.md#handing-links-to-the-apps):
 * - Android: the verified App Link `<appLinkOrigin>/invite#<invitation>`, which only the app signed
 *   with the certificates that origin lists opens. An invitation of the App Link origin itself is
 *   such a link already, and a browser keeps a page's link to its own origin, so it gets none.
 * - macOS and Windows: the Desktop's URL scheme, `<urlScheme>://invite?link=<invitation>`.
 */
export function appInvitationLink(
  invitation: string,
  handoff: AppHandoff,
  userAgent = navigator.userAgent,
): string | null {
  if (!browserSupportsStoaApp(userAgent)) return null;
  const link = encodeURIComponent(invitation);
  if (/Android/i.test(userAgent)) {
    return new URL(invitation).origin === handoff.appLinkOrigin
      ? null
      : `${handoff.appLinkOrigin}${APP_INVITATION_PATH}#${link}`;
  }
  return `${handoff.urlScheme}://invite?link=${link}`;
}

/** Browsers on platforms with a Stoa app (Android, macOS, Windows), which can hand links to it. */
export function browserSupportsStoaApp(userAgent = navigator.userAgent): boolean {
  if (/Android/i.test(userAgent)) return true;
  if (/iPhone|iPad|iPod/i.test(userAgent)) return false;
  return /Macintosh|Mac OS X|Windows/i.test(userAgent);
}

/** Where this Server hands links to its distribution's apps, loaded when `wanted` in a browser on
 * a platform with a Stoa app; null until then and elsewhere. */
function appHandoff(
  wanted: boolean,
  onError: (reason: unknown) => void,
): Accessor<AppHandoff | null> {
  const handoff = signal<AppHandoff | null>(null);
  if (!wanted || !browserSupportsStoaApp() || inNativeShell()) return handoff;
  let active = true;
  onCleanup(() => {
    active = false;
  });
  void api
    .appHandoff()
    .then((value) => {
      if (active) handoff.set(value);
    })
    .catch((reason: unknown) => {
      if (active) onError(reason);
    });
  return handoff;
}

export function pairingCodeFromPath(pathname = window.location.pathname) {
  const match = /^\/pair\/([a-z0-9-]+)\/?$/i.exec(pathname);
  return match?.[1] ? normalizeInvitationCode(match[1]) : null;
}

function secretFromHash(hash: string): Bytes | null {
  if (!hash.startsWith("#")) return null;
  try {
    return exactLength(fromBase64url(hash.slice(1)), 32);
  } catch {
    return null;
  }
}

/**
 * The secret in the opened invitation link. It stays in the address until the invitation is used,
 * so a reload or a handoff to another browser or the app still carries the whole link.
 */
export function invitationSecret(): Bytes | null {
  if (!pairingCodeFromPath()) return null;
  return secretFromHash(window.location.hash);
}

/** A used invitation's secret leaves the address and the browser history entry. */
function forgetInvitationSecret() {
  const { hash, pathname, search } = window.location;
  if (hash) history.replaceState(history.state, "", pathname + search);
}

function pastedInvitation(input: string): { code: string; secret: Bytes; url: URL } | null {
  try {
    const url = new URL(input.trim());
    if (url.origin !== window.location.origin) return null;
    const code = pairingCodeFromPath(url.pathname);
    const secret = secretFromHash(url.hash);
    return code && secret ? { code, secret, url } : null;
  } catch {
    return null;
  }
}

/** A name the person can recognize this device by in the Host's device list. */
export function defaultDeviceName(
  userAgent = navigator.userAgent,
  brave = typeof navigator !== "undefined" && "brave" in navigator,
) {
  // Brave reports itself as Chrome; only its own navigator field tells them apart.
  const browser = brave
    ? "Brave"
    : /Edg\//.test(userAgent)
      ? "Edge"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Firefox\//.test(userAgent)
          ? "Firefox"
          : /Safari\//.test(userAgent)
            ? "Safari"
            : "Browser";
  const system = /Android/.test(userAgent)
    ? "Android"
    : /iPhone|iPad/.test(userAgent)
      ? "iOS"
      : /Mac OS X/.test(userAgent)
        ? "macOS"
        : /Windows/.test(userAgent)
          ? "Windows"
          : /Linux/.test(userAgent)
            ? "Linux"
            : null;
  return system ? `${browser} · ${system}` : browser;
}

const APP_DEVICE_NAMES: Record<string, string> = {
  android: text("shell.register.appDevice.android"),
  macos: text("shell.register.appDevice.macos"),
  windows: text("shell.register.appDevice.windows"),
};

function pendingOpenPaneReturnPath(): string | null {
  const pending = peekPendingDeepLink();
  if (!pending) return null;
  try {
    const parsed = new URL(pending.url);
    if (parsed.origin !== window.location.origin) return null;
    const paneId = paneIdFromOpenLocation(parsed);
    return paneId ? canonicalOpenPanePath(paneId) : null;
  } catch {
    return null;
  }
}

function historyReturnTo(): string | undefined {
  const state = history.state;
  if (!state || typeof state !== "object") return undefined;
  const value = (state as { stoaReturnTo?: unknown }).stoaReturnTo;
  return typeof value === "string" ? value : undefined;
}

/**
 * Registers this browser or app with a Daemon's one-time invitation. A registered device that
 * opens a Daemon's invitation adds that Host to its own devices.
 */
export function DeviceRegistrationScreen(props: {
  registered: boolean;
  deviceId?: string;
  lostKeyMessage?: string;
  inviteSecret?: Bytes | null;
  returnTo?: string;
}): Child {
  const registered = props.registered;
  const destination = () =>
    pendingOpenPaneReturnPath() ?? safeReturnPath(props.returnTo ?? historyReturnTo());
  const initialCode = pairingCodeFromPath();
  const code = signal(initialCode ?? "");
  const secret = signal(props.inviteSecret ?? null);
  const pending = signal(false);
  const shell = signal(inNativeShell() ? "checking" : "ready");
  const name = signal(defaultDeviceName());
  /** Installed apps always stay registered, and list their Servers themselves. */
  const app = signal(false);
  const remember = signal(true);
  const error = signal<string | null>(
    props.lostKeyMessage ??
      (initialCode && !secret.peek() ? text("shell.register.fullLinkNeeded") : null),
  );
  const submitting = signal(false);
  /** A Host invitation brings in a new person, who gives a name first. */
  const needsPersonName = signal(false);
  const personName = signal("");
  /** A browser on a platform with a Stoa app opened an invitation: the installed app of this
   * Server's distribution can take it instead (`appInvitationLink`). */
  const handoff = appHandoff(!registered, (reason) => error.set(messageOf(reason)));
  const invitationAppLink = () => {
    const current = handoff();
    return current && secret() !== null ? appInvitationLink(window.location.href, current) : null;
  };
  const offersApp = () => !registered && !app() && invitationAppLink() !== null;
  /** An unregistered device asks for the invitation first, then names itself for it. */
  const choosingInvitation = () => !registered && !secret();
  /** A registered device joined the inviting person: who that is now. */
  const joined = signal<string | null>(null);
  /** What the opened invitation does and from whom, as its Server says. */
  const preview = signal<AccessInvitePreview | null>(null);
  /** A Host's own invitation brings an unregistered device in as a new person. */
  const separatePerson = () =>
    !registered && preview()?.kind === "daemon" && joined() === null && !pending();
  /** The app's own screen already confirmed this invitation: it completes once the Server has
   * said what it does. */
  const appConfirmed = signal(false);
  /** A redemption was sent and may have committed; it is finished rather than cancelled. */
  const attempted = signal(false);
  let active = true;
  function loadPreview() {
    const current = secret.peek();
    if (!current) return;
    void previewKeyInvitation(code.peek(), current)
      .then((value) => {
        if (!active) return;
        preview.set(value);
        if (appConfirmed.peek()) void register();
      })
      .catch((reason: unknown) => {
        if (active) error.set(messageOf(reason));
      });
  }
  loadPreview();
  if (initialCode)
    void keyInvitationAttempted(props.deviceId ?? null, initialCode).then((sent) => {
      if (active && sent) attempted.set(true);
    });
  let stopPairing: (() => void) | undefined;
  onCleanup(() => {
    active = false;
    stopPairing?.();
  });
  void nativeEnvironment()
    .then(async (environment) => {
      if (!active) return;
      shell.set("ready");
      if (!environment) return;
      app.set(true);
      name.set(APP_DEVICE_NAMES[environment.platform] ?? text("shell.register.appDevice.other"));
      // Confirmed on the app's own screen already: one press there completes it.
      if (secret.peek() && (await takeNativeInvitationConfirmation()) && active) {
        appConfirmed.set(true);
        if (preview.peek()) void register();
      }
    })
    .catch(() => {
      if (active) shell.set("updateRequired");
    });

  function checkPending(daemonId: string, deviceId: string) {
    stopPairing?.();
    const work = eventWork(async () => {
      if (!active) return;
      try {
        if ((await finishPendingPair(daemonId, deviceId)) && active) {
          stopPairing?.();
          preserveEnrollmentNotice();
          window.location.replace(destination());
        }
      } catch (reason) {
        if (active) error.set(messageOf(reason));
        if (isPermanentRegistrationFailure(reason)) {
          if (active) pending.set(false);
          stopPairing?.();
        } else {
          throw reason;
        }
      }
    }, isTransientEnrollmentFailure);
    const stopSocket = watchPairHost(daemonId, work.trigger);
    stopPairing = () => {
      work.dispose();
      stopSocket();
    };
  }

  const deviceId = props.deviceId;
  if (initialCode && deviceId) {
    void resumeRegistrationScreen(initialCode, deviceId)
      .then((daemonId) => {
        if (!active || !daemonId || pending.peek()) return;
        error.set(null);
        pending.set(true);
        checkPending(daemonId, deviceId);
      })
      .catch((reason: unknown) => {
        if (active) error.set(messageOf(reason));
      });
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    void register();
  }

  /** Leaves the invitation unused, before any redemption was sent: back to the app's Server list,
   * or to the start in a browser. */
  function cancel() {
    if (app.peek()) {
      void openNativeServerList().catch((reason) => error.set(messageOf(reason)));
      return;
    }
    forgetInvitationSecret();
    window.location.replace("/");
  }

  async function register() {
    if (submitting.peek()) return;
    const pasted = secret.peek() ? null : pastedInvitation(code.peek());
    if (pasted) {
      code.set(pasted.code);
      secret.set(pasted.secret);
      if (!registered) {
        // Continue exactly as if the link had been opened, so a reload keeps it and any Pane target.
        const returnTarget = destination();
        const nextState =
          returnTarget !== "/"
            ? {
                ...(history.state && typeof history.state === "object" ? history.state : {}),
                stoaReturnTo: returnTarget,
              }
            : history.state;
        history.replaceState(nextState, "", pasted.url.pathname + pasted.url.hash);
        error.set(null);
        loadPreview();
        return;
      }
    }
    const currentSecret = secret.peek();
    if (!currentSecret) {
      error.set(text("shell.register.fullLinkNeeded"));
      return;
    }
    const invitation = { code: code.peek(), secret: currentSecret };
    submitting.set(true);
    error.set(null);
    try {
      const person = personName.peek().trim();
      attempted.set(true);
      const outcome = await redeemKeyInvitation(
        props.deviceId ?? null,
        invitation.code,
        invitation.secret,
        name.peek().trim(),
        app.peek() || remember.peek(),
        person || undefined,
      );
      forgetInvitationSecret();
      secret.set(null);
      if (outcome.pending || outcome.result.joined) {
        pending.set(outcome.pending);
        const pairing = outcome.result.pairing;
        if (outcome.pending && pairing) checkPending(pairing.daemonId, outcome.result.deviceId);
        if (outcome.result.joined) joined.set(outcome.result.personName ?? "");
        submitting.set(false);
        return;
      }
      // The new cookie is in place; start over as the registered device.
      preserveEnrollmentNotice();
      window.location.replace(destination());
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "person_name_required") {
        needsPersonName.set(true);
        error.set(null);
      } else {
        error.set(
          reason instanceof ApiError && reason.status === 429
            ? attemptWaitMessage(ENROLLMENT_LABELS.register, reason.retryAfterSeconds)
            : messageOf(reason),
        );
      }
      // A refused redemption is forgotten and may be cancelled; one still kept may have committed.
      attempted.set(
        await keyInvitationAttempted(props.deviceId ?? null, invitation.code).catch(() => true),
      );
      submitting.set(false);
    }
  }

  const form = () => (
    <main class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay max-[480px]:p-6"
        aria-labelledby="register-title"
      >
        <div class="mb-8 grid size-10 place-items-center" aria-hidden="true">
          <BrandMark size={40} />
        </div>
        <h1 id="register-title" class="mt-6 mb-2 text-display font-semibold tracking-[-0.025em]">
          {() => {
            const person = preview()?.personName;
            return joined() !== null
              ? text("shell.register.title.joined")
              : needsPersonName()
                ? text("shell.register.title.welcome")
                : secret() && preview()?.kind === "device"
                  ? person
                    ? text("shell.register.title.joinPerson", { person })
                    : text("shell.register.title.joinInviter")
                  : registered
                    ? text("shell.register.title.addHost")
                    : secret()
                      ? text("shell.register.title.register")
                      : text("shell.register.title.start");
          }}
        </h1>
        <p class="mb-6 max-w-copy text-muted-foreground">
          {() =>
            pending()
              ? ENROLLMENT_LABELS.pendingHost
              : joined() !== null
                ? joined()
                  ? text("shell.register.description.joinedPerson", { person: joined() })
                  : text("shell.register.description.joinedInviter")
                : needsPersonName()
                  ? text("shell.register.description.personName")
                  : secret() && preview()?.kind === "device"
                    ? text("shell.register.description.joinDevices")
                    : registered
                      ? text("shell.register.description.addHost")
                      : secret()
                        ? text("shell.register.description.register")
                        : text("shell.register.description.start")
          }
        </p>
        <Show when={() => secret() !== null && joined() === null && !pending()}>
          <p class="mb-2 text-meta text-muted-foreground">
            {text("shell.register.server", { server: window.location.host })}
          </p>
        </Show>
        <Show when={separatePerson}>
          <p class="mb-2 rounded-lg bg-surface-muted p-3 text-description text-foreground">
            {text("shell.register.separatePerson")}
          </p>
        </Show>
        <Show when={() => joined() !== null || pending()}>
          <Button class="min-h-11 w-full" onClick={() => window.location.replace(destination())}>
            {ENROLLMENT_LABELS.continue}
          </Button>
        </Show>
        <form
          hidden={() => joined() !== null || pending()}
          class="mt-8 grid gap-6"
          onSubmit={(event) => void submit(event)}
        >
          <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={() => !secret()}>
            <FormField label={text("shell.register.invitationLink")} htmlFor="register-code">
              <Input
                class="min-h-11"
                id="register-code"
                name="code"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                placeholder="https://…/pair/…#…"
                value={code}
                onInput={(event) => code.set(event.currentTarget.value)}
                required
              />
            </FormField>
          </Show>
          <Show when={needsPersonName}>
            <FormField label={ENROLLMENT_LABELS.personName} htmlFor="register-person">
              <Input
                class="min-h-11"
                id="register-person"
                name="personName"
                maxLength={40}
                autocomplete="name"
                value={personName}
                onInput={(event) => personName.set(event.currentTarget.value)}
                required
                autofocus
              />
            </FormField>
          </Show>
          {registered ? null : (
            <Show when={() => !choosingInvitation() && !app()}>
              <FormField label={text("shell.register.deviceName")} htmlFor="register-name">
                <Input
                  class="min-h-11"
                  id="register-name"
                  name="deviceName"
                  maxLength={64}
                  value={name}
                  onInput={(event) => name.set(event.currentTarget.value)}
                  required
                />
              </FormField>
            </Show>
          )}
          {registered ? null : (
            <Show when={() => !app() && !choosingInvitation()}>
              <div class="flex items-start justify-between gap-4">
                <label for="register-remember" class="grid gap-1">
                  <span id="register-remember-label" class="text-control font-medium">
                    {text("shell.register.remember")}
                  </span>
                  <span
                    id="register-remember-description"
                    class="text-description text-muted-foreground"
                  >
                    {text("shell.register.rememberDescription")}
                  </span>
                </label>
                <Switch
                  id="register-remember"
                  aria-labelledby="register-remember-label"
                  aria-describedby="register-remember-description"
                  checked={remember}
                  onCheckedChange={(checked) => remember.set(checked)}
                />
              </div>
            </Show>
          )}
          <div class="grid gap-2">
            <Button
              class="min-h-11"
              type="submit"
              disabled={() =>
                submitting() ||
                // Nothing is confirmed until the Server has said what the invitation does.
                (secret() !== null && preview() === null) ||
                !code().trim() ||
                !name().trim() ||
                (needsPersonName() && !personName().trim())
              }
            >
              {() =>
                submitting()
                  ? text("shell.register.registering")
                  : secret()
                    ? text("shell.register.connect")
                    : registered
                      ? text("shell.register.addHost")
                      : choosingInvitation()
                        ? text("shell.register.next")
                        : ENROLLMENT_LABELS.register
              }
            </Button>
            <Show when={() => secret() !== null && !attempted()}>
              <Button
                class="min-h-11"
                variant="outline"
                type="button"
                disabled={submitting}
                onClick={cancel}
              >
                {text("shell.register.cancel")}
              </Button>
            </Show>
            <Show when={() => app() && choosingInvitation()}>
              <Button
                class="min-h-11"
                variant="outline"
                onClick={() =>
                  void openNativeServerList().catch((reason) => error.set(messageOf(reason)))
                }
              >
                {text("shell.register.serverList")}
              </Button>
            </Show>
            <Show when={offersApp}>
              <Button
                class="min-h-11"
                variant="outline"
                type="button"
                onClick={() => {
                  const link = invitationAppLink();
                  if (link) window.location.assign(link);
                }}
              >
                {text("shell.register.openInApp")}
              </Button>
            </Show>
          </div>
        </form>
        {registered ? null : (
          <Show when={choosingInvitation}>
            <Collapsible class="mt-6 border-t border-border pt-4">
              <CollapsibleTrigger
                render={(trigger) => (
                  <Button
                    variant="ghost"
                    class="-mx-3 w-[calc(100%+1.5rem)] justify-start text-muted-foreground [&>svg:last-child]:ml-auto [&>svg:last-child]:transition-transform [&>svg:last-child]:duration-standard [&>svg:last-child]:ease-standard aria-expanded:[&>svg:last-child]:rotate-180"
                    {...trigger}
                  >
                    {text("shell.register.noHostYet")}
                    <ChevronDown />
                  </Button>
                )}
              />
              <CollapsibleContent class="pt-3">
                <HostInstallGuide />
              </CollapsibleContent>
            </Collapsible>
          </Show>
        )}
      </section>
    </main>
  );
  return () => {
    const current = shell();
    if (current === "checking") return untrack(() => <LoadingScreen />);
    if (current === "updateRequired") return untrack(() => <AppUpdateRequiredScreen />);
    return untrack(form);
  };
}

/**
 * `/invite` in a browser: the Android app did not take the invitation another Server's page handed
 * to it, as it is not installed or has not verified its App Links yet. The invitation link, with
 * its secret, is in the fragment; this page never reads it and takes it out of the address and
 * history at once, so it stays on the device and only the inviting Server's page holds it.
 */
export function AppMissingScreen(): Child {
  history.replaceState(null, "", APP_INVITATION_PATH);
  const canGoBack = history.length > 1;
  return (
    <main class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay max-[480px]:p-6"
        aria-labelledby="app-missing-title"
      >
        <div class="mb-8 grid size-10 place-items-center" aria-hidden="true">
          <BrandMark size={40} />
        </div>
        <h1 id="app-missing-title" class="mt-6 mb-2 text-display font-semibold tracking-[-0.025em]">
          {text("shell.appMissing.title")}
        </h1>
        <p class="max-w-copy text-muted-foreground">{text("shell.appMissing.description")}</p>
        {canGoBack ? (
          <Button
            type="button"
            variant="outline"
            class="mt-8 min-h-11 w-full"
            onClick={() => history.back()}
          >
            {text("shell.appMissing.back")}
          </Button>
        ) : null}
      </section>
    </main>
  );
}

/**
 * A new Host's approval link opened in a browser that is not registered with this Server. Only a
 * device that already uses Stoa can approve, so this says where to open the link instead of
 * offering to register. An installed Stoa app on this computer or phone may be such a device.
 */
export function ApproveElsewhereScreen(props: { code: string }): Child {
  const error = signal<string | null>(null);
  const handoff = appHandoff(true, (reason) => error.set(messageOf(reason)));
  const appLink = () => {
    const current = handoff();
    return current ? appInvitationLink(window.location.href, current) : null;
  };
  return (
    <main class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay max-[480px]:p-6"
        aria-labelledby="approve-elsewhere-title"
      >
        <div class="mb-8 grid size-10 place-items-center" aria-hidden="true">
          <BrandMark size={40} />
        </div>
        <h1
          id="approve-elsewhere-title"
          class="mt-6 mb-2 text-display font-semibold tracking-[-0.025em]"
        >
          {text("shell.approveElsewhere.title")}
        </h1>
        <p class="max-w-copy text-muted-foreground">
          {text("shell.approveElsewhere.description", { code: props.code })}
        </p>
        <Show when={error}>
          {(message) => (
            <div class="mt-6">
              <Alert>{message}</Alert>
            </div>
          )}
        </Show>
        <Show when={appLink}>
          {(link) => (
            <Button
              type="button"
              variant="outline"
              class="mt-8 min-h-11 w-full"
              onClick={() => window.location.assign(link())}
            >
              {text("shell.register.openInApp")}
            </Button>
          )}
        </Show>
      </section>
    </main>
  );
}

/**
 * Unauthenticated `/open?paneId=...` handoff for browsers on platforms that ship a Stoa app.
 * Attempts `<urlScheme>://open` of this Server's distribution once on entry and lets the user
 * reopen the app or register this browser while keeping the Pane link as the post-registration
 * destination.
 */
export function OpenPaneInAppScreen(props: {
  paneId: string;
  onRegisterInBrowser: () => void;
}): Child {
  const shell = signal<"checking" | "ready" | "updateRequired">(
    inNativeShell() ? "checking" : "ready",
  );
  const paneUrl = `${window.location.origin}${canonicalOpenPanePath(props.paneId)}`;
  const appLink = signal<string | null>(null);
  const error = signal<string | null>(null);
  let active = true;
  let launched = false;
  onCleanup(() => {
    active = false;
  });
  void nativeEnvironment()
    .then((environment) => {
      if (!active) return;
      if (environment) {
        props.onRegisterInBrowser();
        return;
      }
      return api.appHandoff().then(
        (handoff) => {
          if (!active) return;
          const link = appOpenPaneLink(paneUrl, handoff);
          appLink.set(link);
          shell.set("ready");
          if (!launched) {
            launched = true;
            window.location.assign(link);
          }
        },
        (reason: unknown) => {
          if (!active) return;
          error.set(messageOf(reason));
          shell.set("ready");
        },
      );
    })
    .catch(() => {
      if (active) shell.set("updateRequired");
    });

  const card = () => (
    <main class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay max-[480px]:p-6"
        aria-labelledby="open-pane-title"
      >
        <div class="mb-8 grid size-10 place-items-center" aria-hidden="true">
          <BrandMark size={40} />
        </div>
        <h1 id="open-pane-title" class="mt-6 mb-2 text-display font-semibold tracking-[-0.025em]">
          {text("shell.openPane.title")}
        </h1>
        <p class="mb-6 max-w-copy text-muted-foreground">{text("shell.openPane.description")}</p>
        <Show when={error}>{(message) => <Alert>{message}</Alert>}</Show>
        <div class="mt-8 grid gap-2">
          <Show when={appLink}>
            {(link) => (
              <Button type="button" class="min-h-11" onClick={() => window.location.assign(link())}>
                {text("shell.register.openInApp")}
              </Button>
            )}
          </Show>
          <Button
            type="button"
            variant="outline"
            class="min-h-11"
            onClick={props.onRegisterInBrowser}
          >
            {text("shell.openPane.registerBrowser")}
          </Button>
        </div>
      </section>
    </main>
  );
  return () => {
    const current = shell();
    if (current === "checking") return untrack(() => <LoadingScreen />);
    if (current === "updateRequired") return untrack(() => <AppUpdateRequiredScreen />);
    return untrack(card);
  };
}

export function NoWorkspaces(props: {
  daemon: MaybeAccessor<DaemonProjection | null>;
  onCreate: () => void;
}): Child {
  const daemon = () => read(props.daemon);
  return (
    <div class="grid flex-1 place-content-center justify-items-center p-8 text-center">
      <span
        class="grid size-12 place-items-center rounded-2xl bg-[var(--brand-surface)] text-primary [&_svg]:size-6"
        aria-hidden="true"
      >
        {() => (daemon() ? <FolderPlus /> : <Server />)}
      </span>
      <h1 class="mt-6 mb-2 text-heading font-semibold tracking-[-0.02em]">
        {() => (daemon() ? text("shell.empty.firstWorkspace") : text("shell.empty.connectHost"))}
      </h1>
      <p class="mb-6 max-w-copy text-description text-muted-foreground">
        {() => {
          const host = daemon();
          return host
            ? text("shell.empty.firstWorkspaceDescription", { host: host.name })
            : text("shell.empty.connectHostDescription");
        }}
      </p>
      {() =>
        daemon() ? (
          <Button onClick={() => props.onCreate()}>
            <FolderPlus /> {text("shell.empty.createWorkspace")}
          </Button>
        ) : (
          <div class="w-full max-w-entry">
            <HostInstallGuide />
          </div>
        )
      }
    </div>
  );
}

export function EmptyWorkspace(props: {
  workspaceId: MaybeAccessor<string>;
  onCreateTab: () => void;
}): Child {
  const activity = mutationActivity();
  const busy = () => activity.busy(`workspace:${read(props.workspaceId)}`);
  return (
    <div class="grid flex-1 place-content-center justify-items-center p-8 text-center">
      <h1 class="mb-2 text-heading font-semibold tracking-[-0.02em]">
        {text("shell.empty.noTabs")}
      </h1>
      <p class="mb-6 max-w-copy text-description text-muted-foreground">
        {text("shell.empty.noTabsDescription")}
      </p>
      <Button disabled={busy} aria-busy={busy} onClick={props.onCreateTab}>
        {shortcutNames.newTab}
      </Button>
    </div>
  );
}

/**
 * The frame the app opens into: a signed-in window's empty rail and Tab header on the window tone
 * around one empty Pane sheet, or a plain sheet before sign-in, matching the first frame
 * `index.html` paints. Data fills it in place, and a spinner appears only when the wait is long.
 * Like the desktop shell, the desktop frame keeps out of the safe areas.
 */
export function AppUpdateRequiredScreen(): Child {
  return (
    <main class="entry-backdrop grid h-dvh place-items-center p-6">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay"
        role="status"
      >
        <BrandMark size={40} />
        <h1 class="mt-6 mb-2 text-display font-semibold">{text("shell.update.required")}</h1>
        <p class="text-muted-foreground">{text("shell.update.requiredDescription")}</p>
      </section>
    </main>
  );
}

export function LoadingScreen(props: { label?: string } = {}): Child {
  const label = props.label ?? text("shell.loading");
  const width = storedSidebarWidth();
  const signedIn = document.documentElement.dataset.boot === "shell";
  return (
    <main
      class={cn(
        "fixed inset-0 grid bg-surface lg:grid-cols-[var(--loading-rail-width)_1fr] lg:bg-background lg:pt-[env(safe-area-inset-top)] lg:pr-[env(safe-area-inset-right)] lg:pb-[env(safe-area-inset-bottom)] lg:pl-[env(safe-area-inset-left)]",
      )}
      style={{ "--loading-rail-width": `${width}px` }}
    >
      {signedIn ? <div class="hidden lg:block" data-tauri-drag-region="deep" /> : null}
      <div class="grid min-h-0 grid-rows-[auto_1fr]">
        {signedIn ? <div class="hidden h-11 lg:block" data-tauri-drag-region="deep" /> : <div />}
        <div
          class={cn(
            "grid min-h-0",
            signedIn && "lg:pr-2 lg:pb-2",
            // Without the rail the sheet keeps the window tone's gap on its left as well.
            signedIn && width === 0 && "lg:pl-2",
          )}
        >
          <DelayedSpinner
            label={label}
            class={cn(signedIn && "lg:rounded-xl lg:bg-surface lg:shadow-layer-pane")}
          />
        </div>
      </div>
    </main>
  );
}

function storedSidebarWidth() {
  try {
    if (localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true") return 0;
    const width = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return width > 0 ? Math.min(420, Math.max(240, width)) : 260;
  } catch {
    return 260;
  }
}

/** How long the next automatic retry waits after `attempt` failed starts: 2 s doubling to 30 s. */
export function retryDelayMs(attempt: number) {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, attempt));
}

export function FatalError(props: {
  message: MaybeAccessor<string>;
  retry?: () => void | Promise<void>;
  /** Retries by itself after a backoff and as soon as the device is back online. */
  autoRetry?: boolean;
  /** Something else retries on its own, so the screen only says so. */
  retriedElsewhere?: boolean;
  /** Failed attempts so far, which lengthen the automatic backoff. */
  attempt?: MaybeAccessor<number>;
}): Child {
  const { retry, autoRetry = false } = props;
  const retrying = signal(false);
  const run = async () => {
    if (!retry) return;
    retrying.set(true);
    try {
      await retry();
    } finally {
      retrying.set(false);
    }
  };
  if (autoRetry && retry) {
    effect(() => {
      const attempt = read(props.attempt ?? 0);
      untrack(() => {
        const timer = window.setTimeout(() => void run(), retryDelayMs(attempt));
        const online = () => void run();
        window.addEventListener("online", online);
        onCleanup(() => {
          window.clearTimeout(timer);
          window.removeEventListener("online", online);
        });
      });
    });
  }
  return (
    <main
      class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4"
      data-tauri-drag-region="deep"
    >
      <section
        class="grid w-full max-w-entry justify-items-center rounded-2xl bg-surface p-8 text-center shadow-layer-overlay max-[480px]:p-6"
        role="alert"
      >
        <span
          class="grid size-12 place-items-center rounded-2xl bg-field text-muted-foreground [&_svg]:size-6"
          aria-hidden="true"
        >
          <CloudOff />
        </span>
        <h1 class="mt-6 mb-2 text-heading font-semibold tracking-[-0.02em]">
          {text("shell.unreachable.title")}
        </h1>
        <p class="text-description text-muted-foreground">{() => read(props.message)}</p>
        {(autoRetry || props.retriedElsewhere) && retry ? (
          <p class="mt-1 text-meta text-muted-foreground">{text("shell.unreachable.autoRetry")}</p>
        ) : null}
        {retry ? (
          <Button class="mt-6" onClick={() => void run()} disabled={retrying}>
            {() => (retrying() ? <LoaderCircle class="animate-spin" /> : null)}
            {text("general.action.retry")}
          </Button>
        ) : null}
      </section>
    </main>
  );
}
