import { chooseLanguage, chosenLanguage } from "@stoa/agent-core/i18n/language";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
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
import { IconButton } from "@/ui/icon-button";
import {
  ArrowLeft,
  ChevronRight,
  Info,
  Keyboard,
  LogOut,
  MonitorSmartphone,
  PanelsTopLeft,
  Plus,
  X,
} from "@/ui/icons";
import { Input } from "@/ui/input";
import { mediaQuery } from "@/ui/media";
import { uniqueId } from "@/ui/popup";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { type AccessDevice, type AccessInvite, ApiError, api } from "../api";
import { deviceLabel } from "../device-label";
import type { AgentNotificationDefault } from "../generated/v3-http-api.schema";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { type HostAgentsState, hostAgentsState } from "../host-agents";
import { cn } from "../lib/utils";
import { nativeBack } from "../native-back";
import { nativeEnvironment, openNativeServerList } from "../native-bridge";
import { installedApp, releases } from "../releases";
import { hostSettingsPath, parentSettingsPath, type SettingsRoute } from "../settings-route";
import type { Versions } from "../versions";
import { StatusDot } from "../workspace-shell/daemon-switcher";
import type { DevicePreferences, DeviceSettings } from "../workspace-shell/device-settings";
import { HostDevicesSettings, InviteCard } from "./access-settings";
import { AppDialog } from "./app-dialog";
import { AppVersionSettings } from "./app-releases";
import { HostAgentsSettings } from "./host-agents-settings";
import { HostInstallGuide } from "./host-install-guide";
import { HostKeyReset } from "./host-key-reset";
import { HostTitlesSettings } from "./host-titles-settings";
import { HostSharesSettings } from "./pane-shares";
import { SettingsContentRow, SettingsGroup, SettingsRow, SettingsSheet } from "./settings-group";
import { ShortcutSettings } from "./shortcut-settings";
import { unsavedChanges } from "./unsaved-changes";
import { HostVersionBadge, HostVersionDetails } from "./version-info";

/** Each language names itself, so a person who cannot read the current one still finds theirs. */
const LANGUAGE_OPTIONS = [
  { label: text("settingsPage.display.language.automatic"), value: "automatic" },
  { label: "English", value: "en" },
  { label: "한국어", value: "ko" },
] as const;

const THEME_OPTIONS = [
  { label: text("settingsPage.display.theme.system"), value: "system" },
  { label: text("settingsPage.display.theme.light"), value: "light" },
  { label: text("settingsPage.display.theme.dark"), value: "dark" },
] as const;
const TERMINAL_THEME_OPTIONS = [
  { label: text("settingsPage.display.terminal.appTheme"), value: "app" },
  { label: text("settingsPage.display.theme.light"), value: "light" },
  { label: text("settingsPage.display.theme.dark"), value: "dark" },
] as const;
type Host = DaemonProjection;
const WEB_LINK_OPTIONS = [
  { label: text("settingsPage.display.links.pane"), value: "pane" },
  { label: text("settingsPage.display.links.external"), value: "external" },
] as const;
type SavePreferences = (next: DevicePreferences) => Promise<void>;

interface SettingsEdit {
  dirty: () => boolean;
  busy: () => boolean;
  /** Saves a draft the user is still typing, as leaving a settings window does. */
  commit?: () => void;
}
type SettingsEdits = Set<SettingsEdit>;

export interface SettingsPageProps {
  route: MaybeAccessor<SettingsRoute>;
  settings: MaybeAccessor<DeviceSettings>;
  /** Whether this device opens web pages in browser Panes, which makes where links open a choice. */
  browserPanes?: MaybeAccessor<boolean>;
  hosts: MaybeAccessor<Host[]>;
  versions: MaybeAccessor<Versions | null>;
  /** The registered device using this window. */
  device?: MaybeAccessor<AccessDevice | null | undefined>;
  /** The agents each Host reports. */
  hostAgents?: MaybeAccessor<HostAgentsState>;
  onDeviceChanged?: () => Promise<void>;
  /** Unregisters this device. */
  onLogout: () => Promise<void>;
  onSave: SavePreferences;
  onUpdateHost: (host: Host, name: string) => Promise<void>;
  onLeaveHost?: (host: Host) => Promise<void>;
  onNavigate: (path: string) => void;
  onExit: () => void;
  onBack?: () => void;
  canForward?: () => boolean;
  onForward?: () => void;
  onUp?: (path: string) => void;
  /** Names a Pane for the user, such as one an Agent Host update waits for. */
  describePane?: (paneId: string) => string | null;
}

/** The width from which the side navigation shows beside a page (Tailwind's `md`). */
const WIDE_SETTINGS_QUERY = "(width >= 768px)";

export function SettingsPage(props: SettingsPageProps): Child {
  const route = () => read(props.route);
  const hosts = () => read(props.hosts);
  const versions = () => read(props.versions);
  const device = () => read(props.device) ?? null;
  const wide = mediaQuery(WIDE_SETTINGS_QUERY);
  const hasDevice = computed(() => device() !== null);
  // Wide screens have the navigation beside the page, so the index shows the first page instead.
  // The width is read when the route is entered: resizing keeps the page and any draft on it.
  const section = computed<SettingsRoute["section"]>(() => {
    const current = route().section;
    if (current !== "index" || !untrack(wide)) return current;
    return hasDevice() ? "device" : "display";
  });
  // Another page starts at its top, not at the scroll offset of the list it was opened from. A
  // navigation entry that keeps focus stays in view.
  let scroller: HTMLElement | undefined;
  let aside: HTMLElement | undefined;
  effect(() => {
    route();
    if (!scroller) return;
    scroller.scrollTop = 0;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && aside?.contains(focused))
      focused.scrollIntoView({ block: "nearest" });
  });
  // The index is the navigation itself, so the side navigation stays away while it shows.
  const indexShown = () => section() === "index";
  const edits: SettingsEdits = new Set();
  const unsaved = unsavedChanges(
    () => Array.from(edits).some((edit) => edit.dirty()),
    () => Array.from(edits).some((edit) => edit.busy()),
  );
  // Settings apply as they change; a field still being typed is saved on the way out.
  const requestLeave = (action: () => void) => {
    for (const edit of edits) edit.commit?.();
    unsaved.requestLeave(action);
  };
  const navigate = (path: string) => requestLeave(() => props.onNavigate(path));
  nativeBack({
    enabled: () => Boolean(props.onBack),
    priority: 1,
    available: () => true,
    forward: () => {
      if (props.canForward?.() && props.onForward) requestLeave(props.onForward);
    },
    dismiss: () => {
      if (props.onBack) requestLeave(props.onBack);
    },
  });
  const selectedHost = computed(() => {
    const current = route();
    return current.section === "host" ? hosts().find((host) => host.id === current.hostId) : null;
  });
  const selectedHostId = computed(() => {
    const current = route();
    return current.section === "host" ? current.hostId : null;
  });
  // A Host's settings start over for another Host, as a page of its own does.
  const hostKey = computed(() => {
    const current = route();
    return current.section === "host" ? (selectedHost()?.id ?? current.hostId) : null;
  });
  const title = () => {
    const current = section();
    if (current === "index") return text("settingsPage.page.title");
    if (current === "host") return selectedHost()?.name ?? text("settingsPage.page.hosts");
    return SETTINGS_PAGES[current].label;
  };
  const description = () => {
    const current = section();
    if (current === "index") return null;
    if (current !== "host") return SETTINGS_PAGES[current].description;
    const host = selectedHost();
    return host
      ? hostStatusLabel(host.status, host.sleeping)
      : text("settingsPage.page.hostMissing");
  };
  // The navigation leads to every page but Keyboard shortcuts, which opens from About.
  const showsBack = () => section() !== "index" && (section() === "shortcuts" || !wide());
  return [
    <section
      class="settings-page absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-surface animate-in fade-in-0 slide-in-from-bottom-1 duration-fast ease-emphasized"
      aria-label={text("settingsPage.page.title")}
    >
      <div
        class="settings-window-drag-region hidden h-10 shrink-0"
        data-tauri-drag-region="deep"
        aria-hidden="true"
      />
      <div
        class="min-h-0 flex-1 overflow-y-auto"
        ref={(element: HTMLElement) => {
          scroller = element;
        }}
      >
        <div
          class={() =>
            cn(
              "mx-auto grid w-full max-w-settings gap-8 px-content-gutter py-8 max-sm:px-compact-gutter max-sm:py-6",
              !indexShown() && "md:grid-cols-[var(--spacing-settings-nav)_minmax(0,1fr)]",
            )
          }
        >
          <aside
            class={() => (indexShown() ? "hidden" : "hidden md:block")}
            ref={(element: HTMLElement) => {
              aside = element;
            }}
          >
            <h1 class="mb-6 flex min-h-11 items-center px-3 text-heading font-semibold tracking-[-0.02em]">
              {text("settingsPage.page.title")}
            </h1>
            <SettingsNavigation
              section={section}
              hostId={selectedHostId}
              hosts={hosts}
              device={hasDevice}
              onNavigate={navigate}
            />
          </aside>
          <main class="min-w-0">
            <header class="mb-6 grid gap-1">
              <div class="flex min-h-11 items-center gap-2">
                <Show when={showsBack}>
                  <IconButton
                    label={() =>
                      section() === "shortcuts"
                        ? text("settingsPage.page.backToAbout")
                        : text("settingsPage.page.backToSettings")
                    }
                    class="-ml-2 size-11"
                    onClick={() =>
                      requestLeave(() =>
                        (props.onUp ?? props.onNavigate)(
                          parentSettingsPath(untrack(route)) ?? "/settings",
                        ),
                      )
                    }
                  >
                    <ArrowLeft />
                  </IconButton>
                </Show>
                <h2 class="min-w-0 flex-1 break-words text-heading font-semibold tracking-[-0.02em]">
                  {title}
                </h2>
                <IconButton
                  label={text("settingsPage.page.close")}
                  tooltip
                  class="size-11"
                  onClick={() => requestLeave(props.onExit)}
                >
                  <X />
                </IconButton>
              </div>
              {() => {
                const line = description();
                return line ? <p class="text-description text-muted-foreground">{line}</p> : null;
              }}
            </header>
            {() => {
              switch (section()) {
                case "index":
                  return (
                    <SettingsIndex
                      device={device}
                      hosts={hosts}
                      versions={versions}
                      onNavigate={navigate}
                    />
                  );
                case "device":
                  return (
                    <div class="grid gap-8">
                      <Show when={device}>
                        {(current) => (
                          <ThisDeviceSettings
                            device={current}
                            edits={edits}
                            onChanged={props.onDeviceChanged}
                            onUnregister={props.onLogout}
                          />
                        )}
                      </Show>
                    </div>
                  );
                case "host":
                  return () =>
                    hostKey() === null ? null : (
                      <HostSettings
                        host={selectedHost}
                        device={device}
                        versions={versions}
                        hostAgents={() => read(props.hostAgents) ?? NO_HOST_AGENTS}
                        edits={edits}
                        describePane={props.describePane}
                        onUpdate={props.onUpdateHost}
                        onLeave={props.onLeaveHost}
                      />
                    );
                case "display":
                  return (
                    <DisplaySettings
                      settings={() => read(props.settings)}
                      browserPanes={() => read(props.browserPanes) ?? false}
                      edits={edits}
                      onSave={props.onSave}
                    />
                  );
                case "about":
                  return <AboutSettings versions={versions} onNavigate={navigate} />;
                case "shortcuts":
                  return <ShortcutSettings />;
              }
            }}
          </main>
        </div>
      </div>
    </section>,
    unsaved.confirmation,
  ];
}

const NO_HOST_AGENTS = hostAgentsState({});

/** The conversation settings belong to the Agent Pane and load with its code. */
function ConversationSettings(): Child {
  const page = signal<{ Page: () => Child } | null>(null);
  let shown = true;
  onCleanup(() => {
    shown = false;
  });
  void import("@/agent/settings/settings-page").then((module) => {
    if (shown) page.set({ Page: module.ConversationSettingsPage });
  });
  return () => {
    const loaded = page();
    return loaded ? untrack(() => <loaded.Page />) : null;
  };
}

/** The pages with a fixed place in Settings; each Host has a page of its own. */
const SETTINGS_PAGES = {
  device: {
    label: text("settingsPage.destinations.device.label"),
    path: "/settings/device",
    icon: MonitorSmartphone,
    description: text("settingsPage.destinations.device.description"),
  },
  display: {
    label: text("settingsPage.destinations.display.label"),
    path: "/settings/display",
    icon: PanelsTopLeft,
    description: text("settingsPage.destinations.display.description"),
  },
  about: {
    label: text("settingsPage.destinations.about.label"),
    path: "/settings/about",
    icon: Info,
    description: text("settingsPage.destinations.about.description"),
  },
  shortcuts: {
    label: text("settingsPage.destinations.shortcuts.label"),
    path: "/settings/shortcuts",
    icon: Keyboard,
    description: text("settingsPage.destinations.shortcuts.description"),
  },
} satisfies Record<
  Exclude<SettingsRoute["section"], "index" | "host">,
  { label: string; path: string; icon: typeof Info; description: string }
>;

type SettingsPageId = keyof typeof SETTINGS_PAGES;

/** The wide layout's side navigation: this device, display, each Host, then About. */
function SettingsNavigation(props: {
  section: Accessor<SettingsRoute["section"]>;
  hostId: Accessor<string | null>;
  hosts: Accessor<Host[]>;
  device: Accessor<boolean>;
  onNavigate: (path: string) => void;
}): Child {
  const item = (id: SettingsPageId) => {
    const page = SETTINGS_PAGES[id];
    const Icon = page.icon;
    // Keyboard shortcuts belongs to About.
    const shown = () => props.section() === id;
    const active = () => shown() || (id === "about" && props.section() === "shortcuts");
    return (
      <NavigationItem active={active} shown={shown} onSelect={() => props.onNavigate(page.path)}>
        <Icon />
        {page.label}
      </NavigationItem>
    );
  };
  const hostsLabel = uniqueId("settings-nav-hosts");
  return (
    <nav class="hidden content-start gap-1 md:grid" aria-label={text("settingsPage.page.title")}>
      <Show when={props.device}>{item("device")}</Show>
      {item("display")}
      <div class="mt-4 grid gap-1">
        <p
          id={hostsLabel}
          class="flex min-h-8 items-center px-3 text-meta font-semibold text-muted-foreground"
        >
          {text("settingsPage.page.hosts")}
        </p>
        <ul class="grid gap-1" aria-labelledby={hostsLabel}>
          <For each={props.hosts} keyBy={(host) => host.id}>
            {(host) => (
              <li>
                <NavigationItem
                  active={() => props.section() === "host" && props.hostId() === host().id}
                  onSelect={() => props.onNavigate(hostSettingsPath(untrack(host).id))}
                >
                  <span class="grid size-4 flex-none place-items-center">
                    <StatusDot status={() => (host().sleeping ? "offline" : host().status)} />
                  </span>
                  <span class="truncate">{() => host().name}</span>
                  <span class="sr-only">
                    {() => hostStatusLabel(host().status, host().sleeping)}
                  </span>
                </NavigationItem>
              </li>
            )}
          </For>
          <li>
            <AddHost
              trigger={(open) => (
                <Button
                  type="button"
                  variant="ghost"
                  aria-haspopup="dialog"
                  class="w-full justify-start gap-3 rounded-md px-3 text-muted-foreground"
                  onClick={open}
                >
                  <Plus />
                  {text("hosts.list.add")}
                </Button>
              )}
            />
          </li>
        </ul>
      </div>
      <div class="mt-4 grid">{item("about")}</div>
    </nav>
  );
}

/** A navigation entry, marked while its page or one under it shows. Choosing the page already
 * shown does nothing. */
function NavigationItem(props: {
  active: Accessor<boolean>;
  shown?: Accessor<boolean>;
  onSelect: () => void;
  children: Child;
}): Child {
  return (
    <Button
      type="button"
      variant="ghost"
      class={() =>
        cn(
          "w-full min-w-0 justify-start gap-3 rounded-md px-3",
          props.active() && "bg-interactive-selected",
        )
      }
      aria-current={() => (props.active() ? "page" : undefined)}
      onClick={() => {
        if (!untrack(props.shown ?? props.active)) props.onSelect();
      }}
    >
      {props.children}
    </Button>
  );
}

/** The narrow layout's start: every page and Host as a list, as a phone's settings are. */
function SettingsIndex(props: {
  device: Accessor<AccessDevice | null>;
  hosts: Accessor<Host[]>;
  versions: Accessor<Versions | null>;
  onNavigate: (path: string) => void;
}): Child {
  const page = (id: SettingsPageId, description?: () => string) => {
    const { icon: Icon, label, path } = SETTINGS_PAGES[id];
    return (
      <SettingsLink
        icon={<Icon />}
        label={label}
        description={description ?? SETTINGS_PAGES[id].description}
        onSelect={() => props.onNavigate(path)}
      />
    );
  };
  return (
    <nav class="grid gap-8" aria-label={text("settingsPage.page.manage")}>
      <SettingsSheet class="overflow-hidden">
        {() => {
          const current = props.device();
          return current ? untrack(() => page("device", () => deviceLabel(current))) : null;
        }}
        {page("display")}
      </SettingsSheet>
      <SettingsGroup
        id="settings-hosts"
        title={text("settingsPage.page.hosts")}
        sheetClass="overflow-hidden"
      >
        <Show
          when={() => props.hosts().length > 0}
          fallback={
            <SettingsContentRow>
              <p class="text-meta text-muted-foreground">{text("hosts.list.empty")}</p>
            </SettingsContentRow>
          }
        >
          <For each={props.hosts} keyBy={(host) => host.id}>
            {(host) => (
              <SettingsLink
                label={() => host().name}
                ariaLabel={() => text("hosts.list.manage", { name: host().name })}
                description={
                  <>
                    {() => hostStatusLabel(host().status, host().sleeping)} ·{" "}
                    <HostVersionBadge versions={props.versions} host={host} />
                  </>
                }
                onSelect={() => props.onNavigate(hostSettingsPath(untrack(host).id))}
              />
            )}
          </For>
        </Show>
        <AddHost
          trigger={(open) => (
            <Button
              type="button"
              variant="ghost"
              aria-haspopup="dialog"
              class="min-h-14 w-full justify-start gap-3 rounded-none px-4 text-control font-normal"
              onClick={open}
            >
              <Plus />
              {text("hosts.list.add")}
            </Button>
          )}
        />
      </SettingsGroup>
      <SettingsSheet class="overflow-hidden">{page("about")}</SettingsSheet>
    </nav>
  );
}

/** A row that opens another settings page. */
function SettingsLink(props: {
  icon?: Child;
  label: MaybeAccessor<string>;
  ariaLabel?: MaybeAccessor<string>;
  description: Child;
  onSelect: () => void;
}): Child {
  return (
    <Button
      type="button"
      variant="ghost"
      class="h-auto min-h-14 w-full justify-start gap-3 rounded-none px-4 py-3 text-left font-normal whitespace-normal"
      aria-label={props.ariaLabel}
      onClick={() => props.onSelect()}
    >
      {props.icon ? <span class="flex text-muted-foreground">{props.icon}</span> : null}
      <span class="grid min-w-0 flex-1 gap-1">
        <span class="truncate text-control font-medium">{() => read(props.label)}</span>
        <small class="text-meta text-muted-foreground">{props.description}</small>
      </span>
      <ChevronRight class="shrink-0 text-muted-foreground" />
    </Button>
  );
}

/** Add Host: a trigger that opens the install guide, with Server list in apps that have one. */
function AddHost(props: { trigger: (open: () => void) => Child }): Child {
  const installOpen = signal(false);
  const manageConnections = signal(false);
  const connectionError = signal("");
  let active = true;
  onCleanup(() => {
    active = false;
  });
  void nativeEnvironment()
    .then((environment) => {
      if (active) manageConnections.set(environment !== null);
    })
    .catch(() => undefined);
  return (
    <>
      {props.trigger(() => installOpen.set(true))}
      <AppDialog open={installOpen} onOpenChange={installOpen.set} title={text("hosts.list.add")}>
        <HostInstallGuide />
        <Show when={manageConnections}>
          <Button
            variant="outline"
            class="justify-self-start"
            onClick={() => {
              connectionError.set("");
              void openNativeServerList().catch(() =>
                connectionError.set(text("hosts.list.serversFailed")),
              );
            }}
          >
            {text("hosts.list.servers")}
          </Button>
          <Show when={connectionError}>
            <Alert>{connectionError}</Alert>
          </Show>
        </Show>
      </AppDialog>
    </>
  );
}

/** Stoa's own version and updates, apps for other devices, diagnostics and the shortcut list. */
function AboutSettings(props: {
  versions: Accessor<Versions | null>;
  onNavigate: (path: string) => void;
}): Child {
  const { icon: Icon, label, path, description } = SETTINGS_PAGES.shortcuts;
  return (
    <div class="grid gap-8">
      <AppVersionSettings app={installedApp()} releases={releases()} versions={props.versions} />
      <SettingsSheet class="overflow-hidden">
        <SettingsLink
          icon={<Icon />}
          label={label}
          description={description}
          onSelect={() => props.onNavigate(path)}
        />
      </SettingsSheet>
    </div>
  );
}

const TERMINAL_FONT_SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20, 24];

/**
 * Applies settings as they change, the way system settings do. Changes made while a save is in
 * flight go out together once its revision arrives; a failed save restores the saved values.
 */
function instantSave<T extends object>(
  saved: Accessor<T>,
  revision: Accessor<number>,
  save: (values: T) => Promise<void>,
) {
  const values = signal(untrack(saved));
  const error = signal<string | null>(null);
  const announcement = signal("");
  let current = untrack(saved);
  let pending: T | null = null;
  let inFlight: number | null = null;
  const flush = async () => {
    const next = pending;
    if (inFlight !== null || !next) return;
    pending = null;
    const started = untrack(revision);
    inFlight = started;
    error.set(null);
    try {
      await save(next);
      announcement.set(text("settingsPage.save.saved"));
    } catch (reason) {
      pending = null;
      current = untrack(saved);
      values.set(current);
      error.set(reason instanceof Error ? reason.message : text("settingsPage.save.failed"));
    } finally {
      inFlight = null;
      if (pending && untrack(revision) !== started) void flush();
    }
  };
  // A new revision is the moment to send queued changes or follow a remote change.
  effect(() => {
    revision();
    untrack(() => {
      if (pending) {
        void flush();
        return;
      }
      if (inFlight === null) {
        current = saved();
        values.set(current);
      }
    });
  });
  const apply = (patch: Partial<T>) => {
    const next = { ...current, ...patch };
    current = next;
    values.set(next);
    pending = next;
    void flush();
  };
  return { values, apply, error, announcement, busy: () => inFlight !== null };
}

/** Registers a draft field with the page so leaving Settings saves what is typed. */
function commitOnLeave(edits: SettingsEdits, commit: () => void) {
  const edit = { dirty: () => false, busy: () => false, commit };
  edits.add(edit);
  onCleanup(() => edits.delete(edit));
}

/**
 * A text field that applies when it is left or Enter is pressed, and goes back to the saved value
 * on Escape or when emptied.
 */
function draftField(saved: Accessor<string>, apply: (value: string) => void) {
  const current = computed(saved);
  const draft = signal(untrack(current));
  effect(() => draft.set(current()));
  const commit = () => {
    const value = draft.peek().trim();
    if (!value) draft.set(current.peek());
    else if (value !== current.peek()) apply(value);
  };
  return {
    draft,
    commit,
    events: {
      onInput: (event: InputEvent & { currentTarget: HTMLInputElement }) =>
        draft.set(event.currentTarget.value),
      onFocusOut: commit,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") draft.set(current.peek());
      },
    },
  };
}

function DisplaySettings(props: {
  settings: Accessor<DeviceSettings>;
  browserPanes: Accessor<boolean>;
  edits: SettingsEdits;
  onSave: SavePreferences;
}): Child {
  const { values, apply, error, announcement } = instantSave<DevicePreferences>(
    () => {
      const settings = props.settings();
      return {
        theme: settings.theme,
        terminalTheme: settings.terminalTheme,
        terminalFontFamily: settings.terminalFontFamily,
        terminalFontSize: settings.terminalFontSize,
        webLinks: settings.webLinks,
      };
    },
    () => props.settings().revision,
    props.onSave,
  );
  const font = draftField(
    () => values().terminalFontFamily,
    (terminalFontFamily) => apply({ terminalFontFamily }),
  );
  commitOnLeave(props.edits, font.commit);
  const fontSizes = computed(
    () =>
      Array.from(new Set([...TERMINAL_FONT_SIZES, values().terminalFontSize])).sort(
        (a, b) => a - b,
      ),
    { equals: (a, b) => a.length === b.length && a.every((size, index) => size === b[index]) },
  );
  return (
    <div class="grid gap-8">
      {() => (error() ? <Alert>{error}</Alert> : null)}
      <span class="sr-only" role="status">
        {announcement}
      </span>
      <SettingsGroup id="settings-appearance" title={text("settingsPage.display.appearance")}>
        <SettingsRow
          label={text("settingsPage.display.theme.label")}
          htmlFor="settings-theme"
          description={text("settingsPage.display.theme.description")}
        >
          <Select
            name="theme"
            value={() => values().theme}
            items={THEME_OPTIONS}
            onValueChange={(theme) => {
              if (theme) apply({ theme });
            }}
          >
            <SelectTrigger id="settings-theme" class="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{text("settingsPage.display.theme.system")}</SelectItem>
              <SelectItem value="light">{text("settingsPage.display.theme.light")}</SelectItem>
              <SelectItem value="dark">{text("settingsPage.display.theme.dark")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow
          label={text("settingsPage.display.language.label")}
          htmlFor="settings-language"
          description={text("settingsPage.display.language.description")}
        >
          <Select
            name="language"
            value={chosenLanguage() ?? "automatic"}
            items={LANGUAGE_OPTIONS}
            onValueChange={(value) => {
              if (!value) return;
              // Stoa's words load once with the page, so the page opens again in the new language.
              chooseLanguage(value === "en" || value === "ko" ? value : null);
              window.location.reload();
            }}
          >
            <SelectTrigger id="settings-language" class="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LANGUAGE_OPTIONS.map((option) => (
                <SelectItem value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsGroup>
      <ConversationSettings />
      <SettingsGroup id="settings-terminal" title={text("settingsPage.display.terminal.title")}>
        <SettingsRow
          label={text("settingsPage.display.theme.label")}
          htmlFor="settings-terminal-theme"
          description={text("settingsPage.display.terminal.themeDescription")}
        >
          <Select
            name="terminalTheme"
            value={() => values().terminalTheme}
            items={TERMINAL_THEME_OPTIONS}
            onValueChange={(terminalTheme) => {
              if (terminalTheme) apply({ terminalTheme });
            }}
          >
            <SelectTrigger id="settings-terminal-theme" class="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="app">{text("settingsPage.display.terminal.appTheme")}</SelectItem>
              <SelectItem value="light">{text("settingsPage.display.theme.light")}</SelectItem>
              <SelectItem value="dark">{text("settingsPage.display.theme.dark")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow
          label={text("settingsPage.display.terminal.font")}
          htmlFor="settings-terminal-font"
          description={text("settingsPage.display.terminal.fontDescription")}
        >
          <Input
            id="settings-terminal-font"
            name="terminalFontFamily"
            class="w-56 max-[480px]:w-full"
            value={font.draft}
            maxLength={256}
            spellcheck={false}
            autocomplete="off"
            {...font.events}
          />
        </SettingsRow>
        <SettingsRow
          label={text("settingsPage.display.terminal.size")}
          htmlFor="settings-terminal-size"
        >
          <Select
            name="terminalFontSize"
            value={() => String(values().terminalFontSize)}
            items={() => fontSizes().map((size) => ({ label: `${size}px`, value: String(size) }))}
            onValueChange={(size) => {
              if (size) apply({ terminalFontSize: Number(size) });
            }}
          >
            <SelectTrigger id="settings-terminal-size" class="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <For each={fontSizes}>
                {(size) => <SelectItem value={String(size())}>{size()}px</SelectItem>}
              </For>
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsGroup>
      <Show when={props.browserPanes}>
        <SettingsGroup id="settings-links" title={text("settingsPage.display.links.title")}>
          <SettingsRow
            label={text("settingsPage.display.links.webLinks")}
            htmlFor="settings-web-links"
            description={text("settingsPage.display.links.webLinksDescription")}
          >
            <Select
              name="webLinks"
              value={() => values().webLinks}
              items={WEB_LINK_OPTIONS}
              onValueChange={(webLinks) => {
                if (webLinks) apply({ webLinks });
              }}
            >
              <SelectTrigger id="settings-web-links" class="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pane">{text("settingsPage.display.links.pane")}</SelectItem>
                <SelectItem value="external">
                  {text("settingsPage.display.links.external")}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
        </SettingsGroup>
      </Show>
    </div>
  );
}

/** The person and this device: their names, which Agent notifications it gets, one more of the
 * person's devices, and leaving. */
function ThisDeviceSettings(props: {
  device: Accessor<AccessDevice>;
  edits: SettingsEdits;
  onChanged?: () => Promise<void>;
  onUnregister: () => Promise<void>;
  update?: typeof api.updateAccessDevice;
  invite?: typeof api.createAccessInvite;
}): Child {
  const update = props.update ?? api.updateAccessDevice;
  const invite = props.invite ?? api.createAccessInvite;
  const temporary = () => props.device().kind === "temporary";
  const savedNotifyAll = computed(() => props.device().notifyAll);
  const notifyAll = signal(untrack(savedNotifyAll));
  effect(() => notifyAll.set(savedNotifyAll()));
  // A Server that reports no choice leaves the switch to keep its own state.
  const unreported = signal(false);
  const notificationDefault = computed(() =>
    temporary() ? null : props.device().agentNotificationDefault,
  );
  const busy = signal(false);
  const error = signal<string | null>(null);
  const created = signal<AccessInvite | null>(null);
  const confirming = signal(false);
  const leaving = signal(false);
  const name = draftField(
    () => props.device().name,
    (value) => void change({ name: value }),
  );
  const person = draftField(
    () => props.device().personName ?? "",
    (value) => void change({ personName: value }),
  );
  async function change(patch: { name?: string; notifyAll?: boolean; personName?: string }) {
    const before = untrack(props.device);
    error.set(null);
    try {
      await update(patch);
      await props.onChanged?.();
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : text("settingsPage.device.saveFailed"));
      name.draft.set(before.name);
      person.draft.set(before.personName ?? "");
      notifyAll.set(before.notifyAll);
    }
  }
  commitOnLeave(props.edits, name.commit);
  commitOnLeave(props.edits, person.commit);
  async function createInvite() {
    busy.set(true);
    error.set(null);
    try {
      created.set(await invite({ kind: "device" }, props.device().id));
    } catch (reason) {
      error.set(
        reason instanceof Error
          ? reason.message
          : text("settingsPage.deviceManagement.inviteFailed"),
      );
    } finally {
      busy.set(false);
    }
  }
  async function unregister() {
    leaving.set(true);
    error.set(null);
    try {
      // On success the page reloads into registration.
      await props.onUnregister();
    } catch (reason) {
      error.set(
        reason instanceof Error
          ? reason.message
          : text("settingsPage.deviceManagement.unregisterFailed"),
      );
      leaving.set(false);
      confirming.set(false);
    }
  }
  return (
    <>
      <SettingsGroup
        id="device-heading"
        title={text("settingsPage.device.title")}
        description={() =>
          temporary()
            ? text("settingsPage.device.temporary")
            : text("settingsPage.device.registered")
        }
      >
        {() =>
          temporary() ? null : (
            <SettingsRow
              label={text("settingsPage.device.personName.label")}
              htmlFor="settings-person-name"
              description={text("settingsPage.device.personName.description")}
            >
              <Input
                id="settings-person-name"
                name="personName"
                class="w-56 max-[480px]:w-full"
                value={person.draft}
                maxLength={40}
                autocomplete="off"
                spellcheck={false}
                placeholder={text("settingsPage.device.personName.placeholder")}
                {...person.events}
              />
            </SettingsRow>
          )
        }
        <SettingsRow
          label={text("settingsPage.device.name.label")}
          htmlFor="settings-device-name"
          description={() =>
            text("settingsPage.device.name.description", { name: deviceLabel(props.device()) })
          }
        >
          <Input
            id="settings-device-name"
            name="deviceName"
            class="w-56 max-[480px]:w-full"
            value={name.draft}
            maxLength={64}
            autocomplete="off"
            spellcheck={false}
            {...name.events}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup id="settings-notifications" title={text("settingsPage.notifications.title")}>
        <SettingsRow
          label={text("settingsPage.notifications.notifyAll")}
          htmlFor="settings-device-notify-all"
          description={text("settingsPage.notifications.notifyAllDescription")}
        >
          <Switch
            id="settings-device-notify-all"
            checked={() => notifyAll() ?? unreported()}
            onCheckedChange={(checked) => {
              unreported.set(checked);
              notifyAll.set(checked);
              void change({ notifyAll: checked });
            }}
          />
        </SettingsRow>
        <Show when={notificationDefault}>
          {(saved) => (
            <AgentNotificationDefaultSetting
              saved={saved}
              update={update}
              onChanged={props.onChanged}
            />
          )}
        </Show>
      </SettingsGroup>
      <SettingsGroup
        id="settings-device-management"
        title={text("settingsPage.deviceManagement.title")}
      >
        <Show when={() => !temporary()}>
          <SettingsRow
            label={text("settingsPage.deviceManagement.addDevice")}
            description={text("settingsPage.deviceManagement.addDeviceDescription")}
          >
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void createInvite()}
            >
              <Plus />
              {text("settingsPage.deviceManagement.createInvite")}
            </Button>
          </SettingsRow>
          <Show when={created}>
            {(invite) => (
              <SettingsContentRow>
                <InviteCard invite={invite()} />
              </SettingsContentRow>
            )}
          </Show>
        </Show>
        <SettingsRow
          label={text("settingsPage.deviceManagement.unregisterLabel")}
          description={text("settingsPage.deviceManagement.unregisterDescription")}
        >
          <Button
            type="button"
            variant="outline"
            disabled={leaving}
            onClick={() => confirming.set(true)}
          >
            <LogOut />
            {() =>
              leaving()
                ? text("settingsPage.deviceManagement.unregistering")
                : text("settingsPage.deviceManagement.unregister")
            }
          </Button>
        </SettingsRow>
      </SettingsGroup>
      <Show when={error}>
        <Alert>{error}</Alert>
      </Show>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!untrack(leaving)) confirming.set(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>{text("settingsPage.deviceManagement.confirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {() =>
              temporary()
                ? text("settingsPage.deviceManagement.confirmTemporary")
                : text("settingsPage.deviceManagement.confirmRegistered")
            }
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={leaving}>
              {text("settingsPage.deviceManagement.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={leaving}
              onClick={() => void unregister()}
            >
              {() =>
                leaving()
                  ? text("settingsPage.deviceManagement.unregistering")
                  : text("settingsPage.deviceManagement.unregister")
              }
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function AgentNotificationDefaultSetting(props: {
  saved: Accessor<AgentNotificationDefault>;
  update: typeof api.updateAccessDevice;
  onChanged?: () => Promise<void>;
}): Child {
  const { values, apply, error, announcement } = instantSave(
    () => ({ mode: props.saved().mode }),
    () => props.saved().revision,
    async ({ mode }) => {
      try {
        await props.update({
          agentNotificationDefault: { mode, revision: untrack(props.saved).revision },
        });
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 409) await props.onChanged?.();
        throw reason;
      }
      await props.onChanged?.();
    },
  );
  return (
    <>
      <SettingsRow
        label={text("settingsPage.notifications.agentDefault")}
        htmlFor="settings-agent-notification-default"
        description={text("settingsPage.notifications.agentDefaultDescription")}
      >
        <Select
          name="agentNotificationDefault"
          value={() => values().mode}
          items={AGENT_NOTIFICATION_OPTIONS}
          onValueChange={(mode) => {
            if (mode) apply({ mode });
          }}
        >
          <SelectTrigger id="settings-agent-notification-default" class="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {AGENT_NOTIFICATION_OPTIONS.map(({ value, label }) => (
              <SelectItem value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span class="sr-only" role="status">
          {announcement}
        </span>
      </SettingsRow>
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
        </SettingsContentRow>
      </Show>
    </>
  );
}

const AGENT_NOTIFICATION_OPTIONS = [
  { label: text("settingsPage.notifications.all"), value: "all" },
  { label: text("settingsPage.notifications.questions"), value: "questions" },
] as const;

function HostSettings(props: {
  host: Accessor<Host | null | undefined>;
  device: Accessor<AccessDevice | null>;
  versions: Accessor<Versions | null>;
  hostAgents: Accessor<HostAgentsState>;
  edits: SettingsEdits;
  describePane?: (paneId: string) => string | null;
  onUpdate: (host: Host, name: string) => Promise<void>;
  onLeave?: (host: Host) => Promise<void>;
}): Child {
  const display = instantSave(
    () => {
      const host = props.host();
      return { name: host?.name ?? "" };
    },
    () => props.host()?.revision ?? -1,
    (next) => {
      const host = untrack(props.host);
      return host ? props.onUpdate(host, next.name) : Promise.resolve();
    },
  );
  const name = draftField(
    () => display.values().name,
    (value) => display.apply({ name: value }),
  );
  commitOnLeave(props.edits, name.commit);
  const present = computed(() => Boolean(props.host()));
  return (
    <div>
      <Show when={present}>
        <HostDetails {...props} host={() => props.host() as Host} display={display} name={name} />
      </Show>
    </div>
  );
}

/** A Host's settings while the Host exists; its identity holds, only its state changes. */
function HostDetails(props: {
  host: Accessor<Host>;
  device: Accessor<AccessDevice | null>;
  versions: Accessor<Versions | null>;
  hostAgents: Accessor<HostAgentsState>;
  describePane?: (paneId: string) => string | null;
  display: ReturnType<typeof instantSave<{ name: string }>>;
  name: ReturnType<typeof draftField>;
  onLeave?: (host: Host) => Promise<void>;
}): Child {
  const { display, name } = props;
  const hostId = untrack(props.host).id;
  const online = () => props.host().status === "online";
  const hasDevice = computed(() => props.device() !== null);
  const canManage = computed(() => props.device()?.kind !== "temporary");
  return (
    <div class="grid gap-8">
      {() => (display.error() ? <Alert>{display.error}</Alert> : null)}
      <span class="sr-only" role="status">
        {display.announcement}
      </span>
      <HostVersionDetails
        title={text("hosts.overview.title")}
        versions={props.versions}
        host={props.host}
        describePane={props.describePane}
      >
        <SettingsRow
          label={text("hosts.overview.name")}
          htmlFor="host-settings-name"
          description={text("hosts.overview.nameDescription")}
        >
          <Input
            id="host-settings-name"
            name="name"
            class="w-56 max-[480px]:w-full"
            value={name.draft}
            maxLength={512}
            autocomplete="off"
            spellcheck={false}
            {...name.events}
          />
        </SettingsRow>
      </HostVersionDetails>
      <HostAgentsSettings
        hostId={hostId}
        online={online}
        inventory={() => props.hostAgents().inventories[hostId]}
      />
      <HostTitlesSettings
        hostId={hostId}
        online={online}
        inventory={() => props.hostAgents().inventories[hostId]}
      />
      {() => {
        const device = props.device();
        return device ? (
          <HostDevicesSettings hostId={hostId} deviceId={device.id} canInvite={canManage} />
        ) : null;
      }}
      {() =>
        hasDevice() ? (
          <HostSharesSettings hostId={hostId} describePane={props.describePane} />
        ) : null
      }
      {() =>
        hasDevice() ? (
          <HostDangerSettings
            host={props.host}
            canManage={canManage}
            keyReset={() => props.device()?.kind === "device"}
            onLeave={props.onLeave}
          />
        ) : null
      }
    </div>
  );
}

/** What cannot be undone: removing the Host from the person's devices, deleting it from the
 * Server, and resetting its key. */
function HostDangerSettings(props: {
  host: Accessor<Host>;
  canManage: Accessor<boolean>;
  keyReset: Accessor<boolean>;
  onLeave?: (host: Host) => Promise<void>;
}): Child {
  const confirming = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  async function leave() {
    busy.set(true);
    error.set(null);
    const current = untrack(props.host);
    try {
      await (props.onLeave ? props.onLeave(current) : api.leaveDaemon(current.id));
      confirming.set(false);
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : text("hosts.removal.failed"));
      confirming.set(false);
    } finally {
      busy.set(false);
    }
  }
  return (
    <SettingsGroup id="host-danger-title" title={text("hosts.danger.title")}>
      <Show
        when={props.canManage}
        fallback={
          <SettingsContentRow>
            <p class="text-meta text-muted-foreground">
              {withCommand(text("hosts.removal.temporary"), PURGE_COMMAND)}
            </p>
          </SettingsContentRow>
        }
      >
        <SettingsRow
          label={text("hosts.removal.label")}
          description={text("hosts.removal.description")}
        >
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => confirming.set(true)}
          >
            <LogOut />
            {text("hosts.removal.remove")}
          </Button>
        </SettingsRow>
        <SettingsContentRow>
          <p class="text-meta text-muted-foreground">
            {withCommand(text("hosts.removal.purge"), PURGE_COMMAND)}
          </p>
        </SettingsContentRow>
      </Show>
      <Show when={props.keyReset}>
        <HostKeyReset daemonId={untrack(props.host).id} />
      </Show>
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
        </SettingsContentRow>
      </Show>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !untrack(busy)) confirming.set(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>
            {() => text("hosts.removal.confirmTitle", { name: props.host().name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {text("hosts.removal.confirmDescription")}
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{text("hosts.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void leave()}>
              {() => (busy() ? text("hosts.removal.removing") : text("hosts.removal.remove"))}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}

const PURGE_COMMAND = "stoa daemon uninstall --purge";

/** A sentence with its `{{command}}` slot shown as code the user can select and copy. */
function withCommand(sentence: string, command: string): Child {
  const [before, after] = sentence.split("{{command}}");
  return [
    before,
    <code class="rounded bg-field px-1 font-mono text-code select-text">{command}</code>,
    after,
  ];
}

function hostStatusLabel(status: string, sleeping = false) {
  if (sleeping) return text("hosts.status.sleeping");
  if (status === "online") return text("hosts.status.online");
  if (status === "reconnecting") return text("hosts.status.reconnecting");
  return text("hosts.status.offline");
}
