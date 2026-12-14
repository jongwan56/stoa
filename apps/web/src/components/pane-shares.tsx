import {
  type Accessor,
  batch,
  type Child,
  effect,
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
import { Copy, Link2, Link2Off, Plus, RefreshCw } from "@/ui/icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { api, type PaneShare, type PaneShareLifetime, type PaneShareMode } from "../api";
import { paneShareRequests } from "../pane-share-request";
import { AppDialog } from "./app-dialog";
import { FormField } from "./form-field";
import { SettingsContentRow, SettingsGroup, SettingsSheet } from "./settings-group";

const MODE_OPTIONS = [
  { label: text("shares.mode.read"), value: "read" },
  { label: text("shares.mode.write"), value: "write" },
] as const;
const LIFETIME_OPTIONS = [
  { label: text("shares.lifetime.hour"), value: "hour" },
  { label: text("shares.lifetime.day"), value: "day" },
  { label: text("shares.lifetime.week"), value: "week" },
  { label: text("shares.lifetime.month"), value: "month" },
] as const;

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

export function shareModeLabel(mode: PaneShareMode) {
  return mode === "write" ? text("shares.mode.write") : text("shares.mode.read");
}

/** Who opened a link: the names write guests gave, or how many read guests came. */
function guestsLabel(share: PaneShare) {
  if (share.guests.length === 0) return text("shares.list.noGuests");
  const names = share.guests.flatMap((guest) => (guest.name ? [guest.name] : []));
  const last = share.guests.reduce(
    (latest, guest) => (guest.lastSeenAt > latest ? guest.lastSeenAt : latest),
    "",
  );
  const who =
    names.length > 0
      ? [...new Set(names)].join(", ")
      : text("shares.list.guestCount", { count: share.guests.length });
  return text("shares.list.lastSeen", { who, time: dateTime(last) });
}

/** Share links that still open, each with its mode, expiry and guests, and a way to revoke it. */
function ShareList(props: {
  shares: Accessor<PaneShare[]>;
  /** Names the shared Pane, in a list that spans several Panes. */
  describe?: (share: PaneShare) => string | null;
  onRevoked: () => Promise<void> | void;
  revoke: typeof api.revokePaneShare;
  inSettings?: boolean;
}): Child {
  const revoking = signal<PaneShare | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  async function confirm(share: PaneShare) {
    busy.set(true);
    error.set(null);
    try {
      await props.revoke(share.id);
      revoking.set(null);
      await props.onRevoked();
    } catch (reason) {
      error.set(messageOf(reason, text("shares.revoke.failed")));
      revoking.set(null);
    } finally {
      busy.set(false);
    }
  }
  const errorMessage = <Alert>{error}</Alert>;
  const list = (
    <ul class="divide-y divide-border" aria-label={text("shares.list.label")}>
      <For each={props.shares} keyBy={(share) => share.id}>
        {(share) => {
          const pane = () => props.describe?.(share()) ?? null;
          return (
            <li class="flex min-h-14 items-center gap-3 px-4 py-3">
              <Link2 class="size-4 flex-none text-muted-foreground" />
              <div class="grid min-w-0 flex-1 gap-1">
                <span class="flex min-w-0 items-center gap-2">
                  <span class="truncate text-control font-medium">
                    {() => pane() ?? `…${share().hint}`}
                  </span>
                  <span class="flex-none rounded-full bg-interactive-selected px-2 text-caption font-medium">
                    {() => shareModeLabel(share().mode)}
                  </span>
                  <Show when={() => share().forkedFrom}>
                    <span class="flex-none text-caption text-muted-foreground">
                      {text("shares.list.guestFork")}
                    </span>
                  </Show>
                </span>
                <span class="text-meta text-muted-foreground">
                  {() => (pane() ? `…${share().hint} · ` : "")}
                  {() =>
                    text("shares.list.expiry", {
                      time: dateTime(share().expiresAt),
                      guests: guestsLabel(share()),
                    })
                  }
                </span>
              </div>
              <IconButton
                label={() => text("shares.revoke.labelNamed", { hint: share().hint })}
                tooltip
                size="icon-lg"
                disabled={busy}
                onClick={() => revoking.set(untrack(share))}
              >
                <Link2Off />
              </IconButton>
            </li>
          );
        }}
      </For>
    </ul>
  );
  return [
    <Show when={error}>
      {props.inSettings ? <SettingsContentRow>{errorMessage}</SettingsContentRow> : errorMessage}
    </Show>,
    props.inSettings ? list : <SettingsSheet>{list}</SettingsSheet>,
    <AlertDialog
      open={() => revoking() !== null}
      onOpenChange={(open) => {
        if (!open && !untrack(busy)) revoking.set(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>
          {() => text("shares.revoke.title", { hint: revoking()?.hint ?? "" })}
        </AlertDialogTitle>
        <AlertDialogDescription>{text("shares.revoke.description")}</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{text("shares.revoke.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={() => {
              const share = untrack(revoking);
              if (share) void confirm(share);
            }}
          >
            {() => (busy() ? text("shares.revoke.revoking") : text("shares.revoke.confirm"))}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>,
  ];
}

/** A new link, shown only now: it cannot be copied again later. */
function CreatedLink(props: { url: string; presented?: () => Promise<void> }): Child {
  const copied = signal("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.url);
      copied.set(text("shares.created.copied"));
    } catch {
      copied.set(text("shares.created.copyFailed"));
    }
  }
  return (
    <div
      ref={(element) => {
        if (!props.presented) return;
        let frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => {
            if (element.isConnected && element.getClientRects().length) void props.presented?.();
          });
        });
        onCleanup(() => cancelAnimationFrame(frame));
      }}
      class="grid min-w-0 gap-2 rounded-xl bg-field p-4"
    >
      <div class="flex min-w-0 items-center gap-2">
        <code class="min-w-0 flex-1 truncate font-mono text-meta select-text">{props.url}</code>
        <IconButton
          label={text("shares.created.copy")}
          tooltip
          size="icon-lg"
          onClick={() => void copy()}
        >
          <Copy />
        </IconButton>
      </div>
      <p class="text-meta text-muted-foreground">{text("shares.created.copyOnce")}</p>
      <span class="sr-only" role="status">
        {copied}
      </span>
    </div>
  );
}

/**
 * Shares one Agent Pane: makes a read-only or write link that lasts a chosen time, and lists and
 * revokes the Pane's links.
 */
export function PaneShareDialog(props: {
  paneId: MaybeAccessor<string>;
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
  /** A temporary device sees the links but makes none. */
  canShare: MaybeAccessor<boolean>;
  load?: typeof api.paneShares;
  create?: typeof api.createPaneShare;
  revoke?: typeof api.revokePaneShare;
}): Child {
  const load = props.load ?? api.paneShares;
  const create = props.create ?? api.createPaneShare;
  const revoke = props.revoke ?? api.revokePaneShare;
  const paneId = () => read(props.paneId);
  const mode = signal<PaneShareMode>("read");
  const lifetime = signal<PaneShareLifetime>("week");
  const shares = signal<PaneShare[] | null>(null);
  const created = signal<Awaited<ReturnType<typeof api.createPaneShare>> | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  async function refresh(abort?: AbortSignal) {
    try {
      const list = await load(untrack(paneId), abort);
      if (!abort?.aborted) shares.set(list.shares);
    } catch (reason) {
      if (!abort?.aborted) error.set(messageOf(reason, text("shares.list.loadFailed")));
    }
  }
  // Each opening, or another Pane while open, starts from the Pane's current links.
  effect(() => {
    if (!read(props.open)) return;
    paneId();
    untrack(() => {
      created.set(null);
      error.set(null);
    });
    const controller = new AbortController();
    void refresh(controller.signal);
    onCleanup(() => controller.abort());
  });
  async function share() {
    busy.set(true);
    error.set(null);
    try {
      const made = await create(untrack(paneId), {
        mode: untrack(mode),
        lifetime: untrack(lifetime),
      });
      created.set(made);
      await refresh();
    } catch (reason) {
      error.set(messageOf(reason, text("shares.dialog.createFailed")));
    } finally {
      busy.set(false);
    }
  }
  return (
    <AppDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={text("shares.dialog.title")}
      description={text("shares.dialog.description")}
      class="max-w-lg"
    >
      <div class="grid min-w-0 gap-4">
        <Show
          when={() => read(props.canShare)}
          fallback={
            <p class="text-description text-muted-foreground">
              {text("shares.dialog.temporaryAccess")}
            </p>
          }
        >
          <div class="grid gap-3 sm:grid-cols-2">
            <FormField label={text("shares.dialog.mode")} htmlFor="pane-share-mode">
              <Select
                name="mode"
                value={mode}
                items={MODE_OPTIONS}
                onValueChange={(value) => {
                  if (value) mode.set(value);
                }}
              >
                <SelectTrigger id="pane-share-mode" class="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MODE_OPTIONS.map((option) => (
                    <SelectItem value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label={text("shares.dialog.lifetime")} htmlFor="pane-share-lifetime">
              <Select
                name="lifetime"
                value={lifetime}
                items={LIFETIME_OPTIONS}
                onValueChange={(value) => {
                  if (value) lifetime.set(value);
                }}
              >
                <SelectTrigger id="pane-share-lifetime" class="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LIFETIME_OPTIONS.map((option) => (
                    <SelectItem value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          </div>
          <p class="text-description text-muted-foreground">
            {() =>
              mode() === "write"
                ? text("shares.dialog.writeDescription")
                : text("shares.dialog.readDescription")
            }
          </p>
          <Button class="justify-self-start" disabled={busy} onClick={() => void share()}>
            <Plus />
            {() => (busy() ? text("shares.dialog.creating") : text("shares.dialog.create"))}
          </Button>
        </Show>
        {() => {
          const link = created();
          return link ? <CreatedLink url={link.url} presented={link.presented} /> : null;
        }}
        <Show when={error}>
          <Alert>{error}</Alert>
        </Show>
        <Show when={() => (shares()?.length ?? 0) > 0}>
          <div class="grid gap-2">
            <h3 class="text-control font-medium">{text("shares.list.label")}</h3>
            <ShareList shares={() => shares() ?? []} revoke={revoke} onRevoked={() => refresh()} />
          </div>
        </Show>
      </div>
    </AppDialog>
  );
}

/** Every share link of a Host's Panes, in the Host's settings. */
export function HostSharesSettings(props: {
  hostId: string;
  describePane?: (paneId: string) => string | null;
  load?: typeof api.daemonShares;
  revoke?: typeof api.revokePaneShare;
}): Child {
  const load = props.load ?? api.daemonShares;
  const revoke = props.revoke ?? api.revokePaneShare;
  const shares = signal<PaneShare[] | null>(null);
  const error = signal<string | null>(null);
  async function refresh(abort?: AbortSignal) {
    try {
      const list = await load(props.hostId, abort);
      if (!abort?.aborted) {
        shares.set(list.shares);
        error.set(null);
      }
    } catch (reason) {
      if (!abort?.aborted) error.set(messageOf(reason, text("shares.list.loadFailed")));
    }
  }
  const controller = new AbortController();
  void refresh(controller.signal);
  onCleanup(() => controller.abort());
  return (
    <SettingsGroup id={`host-shares-title-${props.hostId}`} title={text("shares.host.title")}>
      <SettingsContentRow>
        <p class="text-meta text-muted-foreground">{text("shares.host.description")}</p>
      </SettingsContentRow>
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
          <Show when={() => shares() === null}>
            <Button variant="outline" class="justify-self-start" onClick={() => void refresh()}>
              <RefreshCw />
              {text("shares.host.reload")}
            </Button>
          </Show>
        </SettingsContentRow>
      </Show>
      <Show when={() => shares() === null && !error()}>
        <SettingsContentRow>
          <p class="text-meta text-muted-foreground" role="status">
            {text("shares.host.loading")}
          </p>
        </SettingsContentRow>
      </Show>
      <Show when={() => shares()?.length === 0}>
        <SettingsContentRow>
          <p class="text-meta text-muted-foreground">{text("shares.host.empty")}</p>
        </SettingsContentRow>
      </Show>
      <Show when={() => (shares()?.length ?? 0) > 0}>
        <ShareList
          shares={() => shares() ?? []}
          revoke={revoke}
          describe={(share) => props.describePane?.(share.paneId) ?? null}
          onRevoked={() => refresh()}
          inSettings
        />
      </Show>
    </SettingsGroup>
  );
}

/** The one share dialog of the workspace, opened by any Pane menu's Share… item. */
export function PaneShareHost(props: { canShare: MaybeAccessor<boolean> }): Child {
  const paneId = signal<string | null>(null);
  const open = signal(false);
  paneShareRequests((requested) =>
    batch(() => {
      paneId.set(requested);
      open.set(true);
    }),
  );
  return (
    <Show when={paneId}>
      {(current) => (
        <PaneShareDialog
          paneId={current}
          open={open}
          onOpenChange={open.set}
          canShare={props.canShare}
        />
      )}
    </Show>
  );
}
