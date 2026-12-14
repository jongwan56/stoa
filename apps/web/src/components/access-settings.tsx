import {
  type Child,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { locale, text } from "@/i18n/text";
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
import { IconButton } from "@/ui/icon-button";
import { Copy, LogOut, MonitorSmartphone, Plus, RefreshCw } from "@/ui/icons";
import { type AccessDevice, api } from "../api";
import { deviceLabel } from "../device-label";
import { SettingsContentRow, SettingsGroup, SettingsRow } from "./settings-group";

function messageOf(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback;
}

function dateTime(value: string) {
  return new Date(value).toLocaleString(locale, {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** A new invitation's code and link, to read out or send to the device that joins. */
export function InviteCard(props: {
  invite: Awaited<ReturnType<typeof api.createAccessInvite>>;
}): Child {
  const { invite } = props;
  const copied = signal("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(invite.url);
      copied.set(text("access.invite.copied"));
    } catch {
      copied.set(text("access.invite.copyFailed"));
    }
  }
  return (
    <div
      class="grid min-w-0 gap-3 rounded-xl bg-field p-4"
      ref={(element) => {
        if (!invite.presented) return;
        let frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            if (element.isConnected && element.getClientRects().length) {
              void invite.presented?.().catch((reason: unknown) => {
                copied.set(messageOf(reason, text("access.invite.presentFailed")));
              });
            }
          });
        });
        onCleanup(() => cancelAnimationFrame(frame));
      }}
    >
      <div class="flex min-w-0 items-center gap-2">
        <code class="min-w-0 flex-1 truncate font-mono text-meta text-muted-foreground select-text">
          {invite.url}
        </code>
        <IconButton
          label={text("access.invite.copyLink")}
          tooltip
          size="icon-lg"
          onClick={() => void copy()}
        >
          <Copy />
        </IconButton>
      </div>
      <p class="text-meta text-muted-foreground">
        {text("access.invite.expires", { time: dateTime(invite.expiresAt) })}
      </p>
      {invite.skippedHosts?.length ? (
        <p class="text-meta text-muted-foreground" role="status">
          {text("access.invite.skippedHosts", { hosts: invite.skippedHosts.join(", ") })}
        </p>
      ) : null}
      <span class="sr-only" role="status">
        {copied}
      </span>
    </div>
  );
}

function kindLabel(device: AccessDevice) {
  if (device.current) return text("access.kind.current");
  if (device.kind === "temporary") return text("access.kind.temporary");
  return device.own ? text("access.kind.own") : null;
}

/**
 * The devices that may use a Host on a devices-mode Server. A remembered device invites more and
 * unregisters the ones nobody should have; a temporary one only looks.
 */
export function HostDevicesSettings(props: {
  hostId: string;
  deviceId: string;
  canInvite: MaybeAccessor<boolean>;
  load?: typeof api.accessDevices;
  invite?: typeof api.createAccessInvite;
  revoke?: typeof api.revokeAccessDevice;
}): Child {
  const { hostId } = props;
  const load = props.load ?? api.accessDevices;
  const invite = props.invite ?? api.createAccessInvite;
  const revoke = props.revoke ?? api.revokeAccessDevice;
  const canInvite = () => read(props.canInvite);
  const devices = signal<AccessDevice[] | null>(null);
  const error = signal<string | null>(null);
  const busy = signal(false);
  const created = signal<Awaited<ReturnType<typeof api.createAccessInvite>> | null>(null);
  const removing = signal<AccessDevice | null>(null);
  async function refresh(abort?: AbortSignal) {
    try {
      const list = await load(hostId, abort);
      if (!abort?.aborted) devices.set(list.devices);
    } catch (reason) {
      if (!abort?.aborted) error.set(messageOf(reason, text("access.devices.loadFailed")));
    }
  }
  const controller = new AbortController();
  void refresh(controller.signal);
  onCleanup(() => controller.abort());
  async function invitePerson() {
    busy.set(true);
    error.set(null);
    try {
      created.set(await invite({ kind: "daemon", daemonId: hostId }, props.deviceId));
    } catch (reason) {
      error.set(messageOf(reason, text("access.devices.inviteFailed")));
    } finally {
      busy.set(false);
    }
  }
  async function unregister(device: AccessDevice) {
    busy.set(true);
    error.set(null);
    try {
      await revoke(device.id);
      removing.set(null);
      await refresh();
    } catch (reason) {
      error.set(messageOf(reason, text("access.devices.unregisterFailed")));
      removing.set(null);
    } finally {
      busy.set(false);
    }
  }
  const mayRemove = (device: AccessDevice) => {
    const current = devices()?.find((candidate) => candidate.current);
    return !device.current && current !== undefined && current.kind !== "temporary";
  };
  return (
    <SettingsGroup
      id={`host-devices-title-${hostId}`}
      title={text("access.devices.title")}
      description={text("access.devices.description")}
    >
      <Show
        when={canInvite}
        fallback={
          <SettingsContentRow>
            <p class="text-meta text-muted-foreground">
              {text("access.devices.temporaryCannotInvite")}
            </p>
          </SettingsContentRow>
        }
      >
        <SettingsRow
          label={text("access.devices.invitePerson")}
          description={text("access.devices.invitePersonDescription")}
        >
          <Button
            variant="outline"
            aria-label={text("access.devices.invitePersonAction")}
            disabled={busy}
            onClick={() => void invitePerson()}
          >
            <Plus />
            {text("access.devices.createInvite")}
          </Button>
        </SettingsRow>
      </Show>
      {() => {
        const invite = created();
        return invite ? (
          <SettingsContentRow>
            <InviteCard invite={invite} />
          </SettingsContentRow>
        ) : null;
      }}
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
        </SettingsContentRow>
      </Show>
      <Show when={() => devices() === null && !error()}>
        <SettingsContentRow>
          <p class="text-meta text-muted-foreground" role="status">
            {text("access.devices.loading")}
          </p>
        </SettingsContentRow>
      </Show>
      <Show when={() => (devices()?.length ?? 0) > 0}>
        <ul class="divide-y divide-border" aria-label={text("access.devices.list")}>
          <For each={devices} keyBy={(device) => device.id}>
            {(device) => (
              <li class="flex min-h-14 items-center gap-3 px-4 py-3">
                <MonitorSmartphone class="size-4 flex-none text-muted-foreground" />
                <div class="grid min-w-0 flex-1 gap-1">
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="truncate text-control font-medium">
                      {() => deviceLabel(device())}
                    </span>
                    {() => {
                      const label = kindLabel(device());
                      return label ? (
                        <span class="flex-none rounded-full bg-interactive-selected px-2 text-caption font-medium">
                          {label}
                        </span>
                      ) : null;
                    }}
                  </span>
                  <span class="text-meta text-muted-foreground">
                    {() =>
                      text("access.devices.lastUsed", { time: dateTime(device().lastActiveAt) })
                    }
                  </span>
                </div>
                <Show when={() => mayRemove(device())}>
                  <IconButton
                    label={() =>
                      text("access.devices.unregisterDevice", { name: deviceLabel(device()) })
                    }
                    tooltip
                    size="icon-lg"
                    disabled={busy}
                    onClick={() => removing.set(untrack(device))}
                  >
                    <LogOut />
                  </IconButton>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={() => error() !== null && devices() === null}>
        <SettingsContentRow>
          <Button variant="outline" class="justify-self-start" onClick={() => void refresh()}>
            <RefreshCw />
            {text("access.devices.reload")}
          </Button>
        </SettingsContentRow>
      </Show>
      <SettingsContentRow>
        <p class="text-meta text-muted-foreground">{text("access.devices.autoExpiry")}</p>
      </SettingsContentRow>
      <AlertDialog
        open={() => removing() !== null}
        onOpenChange={(open) => {
          if (!open && !untrack(busy)) removing.set(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>
            {() => {
              const device = removing();
              return device
                ? text("access.devices.confirmTitle", { name: deviceLabel(device) })
                : "";
            }}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {text("access.devices.confirmDescription")}
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{text("access.devices.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const device = untrack(removing);
                if (device) void unregister(device);
              }}
            >
              {() =>
                busy() ? text("access.devices.unregistering") : text("access.devices.unregister")
              }
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}
