import { type Child, computed, For, type MaybeAccessor, onCleanup, read, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { ChevronsUpDown } from "@/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/ui/menu";
import type {
  DaemonConnectionStatus,
  DaemonProjection,
} from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import { nativeDaemonPickerMode, openNativeDaemonPicker } from "../native-bridge";
import type { ConnectionState } from "../use-projection";

export function StatusDot(props: { status: MaybeAccessor<DaemonConnectionStatus> }): Child {
  return (
    <span
      class={() => {
        const status = read(props.status);
        return cn(
          "status-dot size-[7px] flex-none rounded-full bg-muted-foreground",
          status === "online" && "bg-success",
          status === "reconnecting" && "bg-warning",
        );
      }}
      aria-hidden="true"
    />
  );
}

export function daemonStatusLabel(status?: DaemonConnectionStatus, sleeping = false) {
  if (sleeping) return text("shell.host.status.sleeping");
  return status === "online"
    ? text("shell.host.status.online")
    : status === "reconnecting"
      ? text("shell.host.status.reconnecting")
      : text("shell.host.status.offline");
}

export function connectionLabel(status: ConnectionState) {
  return status === "online"
    ? text("shell.host.status.synced")
    : status === "offline"
      ? text("shell.host.status.offline")
      : status === "connecting"
        ? text("shell.host.status.connecting")
        : text("shell.host.status.reconnecting");
}

export function orderedDaemons(daemons: readonly DaemonProjection[], localId?: string | null) {
  return [...daemons].sort(
    (left, right) =>
      Number(right.id === localId) - Number(left.id === localId) ||
      Number(right.status === "online") - Number(left.status === "online") ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}

export interface DaemonSelection {
  daemon: MaybeAccessor<DaemonProjection | null>;
  daemons: MaybeAccessor<readonly DaemonProjection[]>;
  localId: MaybeAccessor<string | null>;
  connection: MaybeAccessor<ConnectionState>;
  /** What the selected Host's Stoa is doing to itself, such as Updating; shown beside its name. */
  maintenance?: MaybeAccessor<string | null>;
  onSelect: (id: string) => void;
  onError: (reason: unknown) => void;
}

/** The rail and workspace drawer show the selected Daemon, even when its connection drops. */
export function DaemonSwitcher(props: DaemonSelection & { drawer?: boolean }): Child {
  const drawer = props.drawer ?? false;
  const nativePicker = signal<"web" | "native" | "update">("web");
  let cancelled = false;
  void nativeDaemonPickerMode()
    .then((value) => {
      if (!cancelled) nativePicker.set(value);
    })
    .catch(() => undefined);
  onCleanup(() => {
    cancelled = true;
  });
  const expanded = signal(false);
  const showPicker = async (button: HTMLElement) => {
    if (expanded.peek()) return;
    expanded.set(true);
    try {
      await openNativeDaemonPicker(daemon()?.id ?? null, read(props.daemons), button);
    } catch (reason) {
      props.onError(reason);
    } finally {
      expanded.set(false);
    }
  };
  const connection = () => read(props.connection);
  const daemon = () => read(props.daemon);
  const name = () => daemon()?.name ?? text("shell.host.none");
  const status = (): DaemonConnectionStatus => {
    if (connection() === "online")
      return daemon()?.sleeping ? "offline" : (daemon()?.status ?? "offline");
    return connection() === "offline" ? "offline" : "reconnecting";
  };
  const maintenance = () => read(props.maintenance) ?? null;
  const stateLabel = () =>
    connection() !== "online"
      ? connectionLabel(connection())
      : daemon()
        ? (maintenance() ?? daemonStatusLabel(daemon()?.status, daemon()?.sleeping))
        : "";
  const selection = computed(() => orderedDaemons(read(props.daemons), read(props.localId)));
  const row = cn(
    "daemon-switcher flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left font-medium text-foreground",
    "text-control",
    drawer ? "h-11 min-h-11" : "h-8 min-h-8 touch:h-(--size-touch-target)",
  );
  const itemClass = drawer ? "min-h-11" : undefined;
  const content = () => (
    <>
      <StatusDot status={status} />
      <span class="min-w-0 flex-1 truncate">{name}</span>
      <span
        class={() =>
          !stateLabel() || (status() === "online" && !maintenance())
            ? "sr-only"
            : "shrink-0 text-caption font-normal text-muted-foreground"
        }
        role="status"
      >
        {stateLabel}
      </span>
    </>
  );
  const label = () =>
    [text("shell.host.switch", { name: name() }), stateLabel()].filter(Boolean).join(" · ");
  const triggerClass = cn(row, "justify-start [&_svg]:text-muted-foreground");
  return () => {
    if (nativePicker() === "update") {
      return (
        <div class={row}>
          {content()}
          <span class="shrink-0 text-caption font-normal text-muted-foreground">
            {text("shell.update.requiredShort")}
          </span>
        </div>
      );
    }
    if (nativePicker() === "native") {
      return (
        <Hint text={name}>
          {(trigger) => (
            <Button
              variant="ghost"
              class={triggerClass}
              aria-label={label}
              aria-haspopup="menu"
              aria-expanded={expanded}
              {...trigger}
              onClick={(event) => void showPicker(event.currentTarget as HTMLButtonElement)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                void showPicker(event.currentTarget as HTMLButtonElement);
              }}
            >
              {content()}
              <ChevronsUpDown />
            </Button>
          )}
        </Hint>
      );
    }
    return selection().length < 2 ? (
      <div class={row}>{content()}</div>
    ) : (
      <DropdownMenu>
        <DropdownMenuTrigger>
          {(trigger) => (
            <Hint text={name}>
              {(hint) => (
                <Button
                  {...trigger}
                  variant="ghost"
                  class={triggerClass}
                  aria-label={label}
                  ref={(element) => {
                    trigger.ref(element);
                    hint.ref(element);
                  }}
                >
                  {content()}
                  <ChevronsUpDown />
                </Button>
              )}
            </Hint>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent class="min-w-56" side="top" align="start" sideOffset={4}>
          <DropdownMenuRadioGroup value={() => daemon()?.id} onValueChange={props.onSelect}>
            <For each={selection} keyBy={(host) => host.id}>
              {(host) => {
                const hostStatus = () => daemonStatusLabel(host().status, host().sleeping);
                return (
                  <DropdownMenuRadioItem value={host().id} class={itemClass} closeOnClick>
                    <StatusDot status={() => (host().sleeping ? "offline" : host().status)} />
                    <span class="min-w-0 flex-1 truncate">{() => host().name}</span>
                    <span
                      class={() =>
                        hostStatus() === text("shell.host.status.online")
                          ? "sr-only"
                          : "shrink-0 text-caption text-muted-foreground"
                      }
                    >
                      {hostStatus}
                    </span>
                  </DropdownMenuRadioItem>
                );
              }}
            </For>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };
}
