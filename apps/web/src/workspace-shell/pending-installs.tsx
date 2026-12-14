import { type Accessor, type Child, computed, effect, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { ChevronRight, MonitorUp } from "@/ui/icons";
import { api, type InstallSessionSummary } from "../api";
import { AppDialog } from "../components/app-dialog";
import { type Bytes, exactLength, fromBase64url } from "../e2e/bytes";
import { approveHostFromLink } from "../e2e/enrollment";
import { equalInstallSessions } from "../install-sessions";
import { SequentialReader } from "../sequential-reader";
import { messageOf } from "./error-message";

/** The code of the approval link this page was opened from, if any. */
export function installApprovalCodeFromPath(pathname = window.location.pathname) {
  return pathname.match(/^\/install\/approve\/([^/]+)$/)?.[1];
}

/** The secret in an approval link's fragment, which proves the link to the Server and confirms
 * the approving device to the new Host. */
function approvalLinkSecret(hash = window.location.hash): Bytes | null {
  if (!hash.startsWith("#")) return null;
  try {
    return exactLength(fromBase64url(hash.slice(1)), 32);
  } catch {
    return null;
  }
}

export function InstallBanner(props: {
  installs: Accessor<InstallSessionSummary[]>;
  deviceId: Accessor<string | undefined>;
  onChanged: () => void;
}): Child {
  const targetCode = signal(installApprovalCodeFromPath());
  const linkSecret = targetCode.peek() ? approvalLinkSecret() : null;
  // The same request polled again keeps its dialog as it is.
  const install = computed(
    () => props.installs().find((item) => item.userCode === targetCode()) ?? props.installs()[0],
    {
      equals: (previous, next) =>
        previous === next ||
        (previous !== undefined && next !== undefined && equalInstallSessions([previous], [next])),
    },
  );
  const open = signal(Boolean(targetCode()));
  const failure = signal<string | null>(null);
  async function decide(action: (code: string) => Promise<unknown>, code: string) {
    failure.set(null);
    try {
      await action(code);
    } catch (reason) {
      failure.set(messageOf(reason));
      return;
    }
    open.set(false);
    props.onChanged();
    // The link's secret leaves the address and the history entry.
    window.history.replaceState(null, "", "/");
  }
  const secretFor = (code: string) => (code === targetCode() ? linkSecret : null);
  return (
    <Show when={install}>
      {(current) => (
        <>
          <Button
            variant="ghost"
            type="button"
            class="h-auto touch:min-h-(--size-touch-target) shrink-0 justify-start gap-3 rounded-none border-0 bg-warning-surface px-4 py-3 text-left text-foreground"
            onClick={() => {
              targetCode.set(undefined);
              failure.set(null);
              open.set(true);
            }}
          >
            <MonitorUp size={18} />
            <span class="grid flex-1">
              <strong>{text("shell.pendingInstalls.title")}</strong>
              <small class="text-muted-foreground">
                {() => text("shell.pendingInstalls.waiting", { count: props.installs().length })}
              </small>
            </span>
            <ChevronRight size={18} />
          </Button>
          <InstallDialog
            install={current}
            secret={() => secretFor(current().userCode)}
            failure={failure}
            open={() =>
              open() && (targetCode() === undefined || targetCode() === current().userCode)
            }
            onOpenChange={(next) => open.set(next)}
            onApprove={() => {
              const code = current().userCode;
              const secret = secretFor(code);
              const deviceId = props.deviceId();
              // A relink is approved as it is; a new Host only from its link, on this device.
              if (!current().existingDaemonId) {
                if (!secret || !deviceId) throw new Error("A new Host is approved from its link");
                return decide((code) => approveHostFromLink(deviceId, code, secret), code);
              }
              return decide((code) => api.approveInstall(code), code);
            }}
            onDeny={() => decide(api.denyInstall, current().userCode)}
          />
        </>
      )}
    </Show>
  );
}

function InstallDialog(props: {
  install: Accessor<InstallSessionSummary>;
  /** The secret of the link this request was opened from. */
  secret: Accessor<Bytes | null>;
  failure: Accessor<string | null>;
  open: Accessor<boolean>;
  onOpenChange: (open: boolean) => void;
  onApprove: () => Promise<void>;
  onDeny: () => Promise<void>;
}): Child {
  const { install } = props;
  // The dialog's title and description are fixed while it is drawn; a different request draws it
  // again.
  return () => {
    const current = install();
    // A new Host is approved only from the link its install printed, which pairs this device with
    // it; without the link this device can only point to it or reject the request.
    const newHost = !current.existingDaemonId;
    const fromLink = newHost && props.secret() !== null;
    const needsLink = newHost && !fromLink;
    return (
      <AppDialog
        open={props.open}
        onOpenChange={props.onOpenChange}
        title={
          fromLink
            ? text("shell.pendingInstalls.addTitle", { host: current.hostname })
            : needsLink
              ? text("shell.pendingInstalls.waitingTitle", { host: current.hostname })
              : text("shell.pendingInstalls.reconnectTitle")
        }
        description={
          newHost
            ? `${current.platform} · ${current.architecture}`
            : `${current.hostname} · ${current.platform} ${current.architecture}`
        }
      >
        <dl class="mt-4 grid gap-2">
          <div class="flex justify-between gap-4 border-b border-border py-2">
            <dt class="text-muted-foreground">{text("shell.pendingInstalls.code")}</dt>
            <dd class="m-0 font-mono text-code">{current.userCode}</dd>
          </div>
          <div class="flex justify-between gap-4 border-b border-border py-2">
            <dt class="text-muted-foreground">{text("shell.pendingInstalls.version")}</dt>
            <dd class="m-0 font-mono text-code">{current.daemonVersion}</dd>
          </div>
        </dl>
        {fromLink ? (
          <p class="mt-4 text-description text-muted-foreground">
            {text("shell.pendingInstalls.useHere")}
          </p>
        ) : needsLink ? (
          <p class="mt-4 text-description text-muted-foreground">
            {text("shell.pendingInstalls.openLink", { host: current.hostname })}
          </p>
        ) : null}
        <Show when={props.failure}>{(message) => <Alert class="mt-4">{message}</Alert>}</Show>
        <div class="mt-6 flex justify-end gap-2 max-lg:flex-wrap [@media(pointer:coarse)]:flex-wrap">
          <Button variant="outline" type="button" onClick={() => void props.onDeny()}>
            {text("shell.pendingInstalls.reject")}
          </Button>
          {needsLink ? null : (
            <Button type="button" onClick={() => void props.onApprove()}>
              {fromLink ? text("shell.pendingInstalls.add") : text("shell.pendingInstalls.approve")}
            </Button>
          )}
        </div>
      </AppDialog>
    );
  };
}

/** The Daemon relinks and new Hosts waiting for approval in the current scope, read when the page
 * shows or comes online, when the control connection comes up, and on the Server's announcements,
 * which include each request's expiry on the Server's clock. */
export function pendingInstalls(connect: Accessor<boolean>): {
  pending: Accessor<InstallSessionSummary[]>;
  refreshPending: () => void;
  connected(): void;
} {
  const pending = signal<InstallSessionSummary[]>([]);
  let refresh: () => void = () => {};
  effect(() => {
    if (!connect()) return;
    const enabled = () => document.visibilityState === "visible" && navigator.onLine;
    const poller = new SequentialReader<InstallSessionSummary[]>({
      name: "pendingInstalls",
      load: (signal) => api.pendingInstalls(signal),
      onValue: (value) => pending.set(value),
      equals: equalInstallSessions,
      enabled,
    });
    const wake = () => {
      if (enabled()) poller.refresh();
      else poller.pause();
    };
    refresh = wake;
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("offline", wake);
    wake();
    onCleanup(() => {
      refresh = () => {};
      poller.stop();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", wake);
    });
  });
  return {
    pending,
    refreshPending: () => refresh(),
    connected() {
      refresh();
    },
  };
}
