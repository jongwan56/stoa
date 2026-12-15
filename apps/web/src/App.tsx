import { currentDraftOwner, DRAFT_OWNER } from "@stoa/agent-core/draft-owner";
import {
  type Accessor,
  batch,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { ENROLLMENT_LABELS } from "@/lib/app-labels";
import {
  AppToast,
  AppToastCard,
  AppToastViewport,
  appToast,
  type ToastPlacement,
} from "@/ui/app-toast";
import { Button } from "@/ui/button";
import { startAccessActivity } from "./access-activity";
import { ConfirmDialogHost } from "./agent/overlays/confirm-dialog";
import { warmDirectAgent } from "./agent-direct";
import { PaneNotificationsContext, setPaneNotifications } from "./agent-notifications";
import {
  AgentOutcomeContext,
  canSetOutcomeHandled,
  setOutcomeHandled,
  setOutcomeRead,
} from "./agent-outcome";
import {
  type AgentPaneCommand,
  createPaneCommandQueue,
  PaneCommandQueue,
} from "./agent-pane-commands";
import { refreshAgentRelay } from "./agent-relay";
import {
  agentInProgressPanes,
  attentionQueue,
  nextAttentionPane,
  waitsOnBackground,
} from "./agent-status";
import { type AuthStatus, api, bindTabDevice, type HostJobSummary } from "./api";
import type { AppShortcutAction } from "./app-shortcuts";
import { browserLaunchAddresses } from "./browser-address";
import { reloadPage, storedTheme } from "./browser-storage";
import { closeNavigation } from "./close-navigation";
import { compactLayout } from "./compact-layout";
import { AppShortcuts } from "./components/app-shortcuts";
import { ClosedItemsDialog } from "./components/closed-items-dialog";
import { ASSISTANT_NAME, ConversationPanel } from "./components/conversation-panel";
import { HostJobsDialog } from "./components/host-jobs-dialog";
import { HostKeyReset } from "./components/host-key-reset";
import { IdentityProvider, identityStore } from "./components/identity";
import { MobileSwipeArea } from "./components/mobile-swipe-area";
import { PaneShareHost } from "./components/pane-shares";
import { SettingsPage } from "./components/settings-page";
import { stoaUpdate } from "./components/stoa-update";
import { onConversationShowPane } from "./conversation";
import { followVoiceScreen } from "./conversation-voice";
import {
  checkHostKeyStatus,
  deviceKeyLostMessage,
  enrollmentNotice,
  type HostKeyStatus,
  isTransientEnrollmentFailure,
  keyMissingHelp,
  keyMissingMessage,
  loadDeviceSession,
  restoreEnrollmentNotice,
  resumeEnrollmentWork,
  resumeKeyInvitation,
  signOutDevice,
  syncHostKeys,
} from "./e2e/enrollment";
import { eventWork, onEnrollmentWork, onHostKeysChanged } from "./e2e/key-events";
import {
  type FocusTarget,
  navigationPaneOrder,
  paneLocation,
  type ResolvedFocusTarget,
  resolveFocusTarget,
} from "./focus-target";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import type { MutationCommand, MutationRequest } from "./generated/v3-mutation.schema";
import type { Tab, Workspace } from "./generated/v3-server-message.schema";
import { HostAgentsContext, hostAgentsState } from "./host-agents";
import { configureHostOperations, hostBecameReady, hostKeyRequired } from "./host-operations";
import { configureHostPreview } from "./host-preview";
import { uuidV7 } from "./ids";
import { cn } from "./lib/utils";
import { terminalCommandsByPane, terminalDirectoriesByPane, updateAgentStatus } from "./model";
import { mutationKey } from "./mutation-coordinator";
import { pendingMutations } from "./mutation-outbox";
import { desktopMouseNavigation, nativeBack } from "./native-back";
import {
  desktopRelayState,
  fileManagerForEnvironment,
  NATIVE_DAEMON_SELECTION_EVENT,
  nativeDaemonId,
  nativeEnvironment,
  takeNativeLaunchDaemon,
} from "./native-bridge";
import { revokeNativeNotifications, startNativeNotifications } from "./native-notifications";
import { type HistoryDestination, navigationHistory } from "./navigation-history";
import { loadNavigationState, saveNavigationState } from "./navigation-persistence";
import { HostJobsProvider, useHostJobs } from "./pane-jobs";
import { agentProviderLabel, paneKindNames } from "./pane-kind";
import { paneIdsInLayout } from "./pane-layout";
import { paneSelection } from "./pane-selection";
import { requestPaneShare } from "./pane-share-request";
import { publishTerminalDirectories, tabTitle } from "./pane-titles";
import type { ProjectionSync } from "./projection-sync";
import { reloadRequired } from "./protocol-guard";
import { appUpdateRelease, installedApp } from "./releases";
import { settingsRoute as createSettingsRoute, hostSettingsPath } from "./settings-route";
import { shareRoute } from "./share-route";
import { recordTelemetry } from "./telemetry";
import { refreshTerminalRelay, warmTerminalRelay } from "./terminal-relay";
import { coarsePointer, usingHardwareKeyboard } from "./touch-input";
import { MutationActivityContext } from "./ui/app-context";
import { Drawer, DrawerContent, type DrawerPull } from "./ui/drawer";
import { IconButton } from "./ui/icon-button";
import { CircleAlert, X } from "./ui/icons";
import { SurfaceActivity } from "./ui/surface";
import { projectionConnection } from "./use-projection";
import {
  announceHostUpgrades,
  deployedVersions,
  hostMaintenanceLabel,
  type Versions,
  WEB_BUILD,
  webBuildChanged,
} from "./versions";
import { webAutoUpdate } from "./web-update";
import { nextWorkspaceName, workspaceFallbackTitle } from "./workspace-creation";
import {
  APP_INVITATION_PATH,
  AppMissingScreen,
  ApproveElsewhereScreen,
  AppUpdateRequiredScreen,
  browserSupportsStoaApp,
  DeviceRegistrationScreen,
  EmptyWorkspace,
  FatalError,
  invitationSecret,
  LoadingScreen,
  NoWorkspaces,
  OpenPaneInAppScreen,
  pairingCodeFromPath,
} from "./workspace-shell/app-screens";
import { appliedTheme } from "./workspace-shell/applied-theme";
import { prepareWorkspaceClose } from "./workspace-shell/close-preparation";
import {
  ConfirmClose,
  ConfirmUnsavedClose,
  closeConfirmation,
  unsavedCloseConfirmation,
} from "./workspace-shell/confirm-close";
import { type DaemonSelection, orderedDaemons } from "./workspace-shell/daemon-switcher";
import { deepLinkRouting } from "./workspace-shell/deep-link-routing";
import {
  canonicalOpenPanePath,
  paneIdFromOpenLocation,
  peekPendingDeepLink,
  publishDeepLink,
} from "./workspace-shell/deep-links";
import {
  DevFixturePage,
  navigationFixtureShell,
  requestedDevFixture,
} from "./workspace-shell/dev-fixtures";
import { deviceSettings } from "./workspace-shell/device-settings";
import { messageOf } from "./workspace-shell/error-message";
import {
  type ItemCommandContext,
  ItemCommandsContext,
  itemIdentity,
  itemWorkspace,
  type PaneCreateTarget,
  type WorkspaceItem,
} from "./workspace-shell/item-commands";
import { MobileShellHeader } from "./workspace-shell/mobile-shell-header";
import { PaneLayout } from "./workspace-shell/pane-canvas";
import { paneDragAcrossTabs } from "./workspace-shell/pane-drag";
import {
  InstallBanner,
  installApprovalCodeFromPath,
  pendingInstalls,
} from "./workspace-shell/pending-installs";
import { RetainedTab, retainedTabs, TabRetentionProvider } from "./workspace-shell/retained-tabs";
import {
  CONVERSATION_MAX_WIDTH,
  CONVERSATION_MIN_WIDTH,
  conversationResize,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  sidebarResize,
} from "./workspace-shell/sidebar-resize";
import { movedTabIds, showTabMove, type TabDropTarget } from "./workspace-shell/tab-moves";
import type { DiscardFiles, UnwrittenFile } from "./workspace-shell/work-pane-close-guard";
import {
  type CloseCommand,
  closeMutation,
  closeWorkspaceItem,
} from "./workspace-shell/workspace-commands";
import { type MutationServer, workspaceMutations } from "./workspace-shell/workspace-mutations";
import { WorkspaceSidebar } from "./workspace-shell/workspace-sidebar";
import { DesktopWorkspaceHeader, WorkspaceTabStrip } from "./workspace-shell/workspace-tab-strip";

const EMPTY_IDS: readonly string[] = [];

function paneCreationContent(target: PaneCreateTarget) {
  if (target === "terminal") return undefined;
  if (target === "git") return { type: "git" } as const;
  if (target === "browser") return { type: "hostPreview", url: "about:blank" } as const;
  return { type: "agentDraft", provider: target.slice("agent:".length) } as const;
}

/** Mutations that record an entry in `closed_items` on the Server. */
function isCloseCommand(command: MutationCommand) {
  return (
    command.type === "workspaceDelete" ||
    command.type === "tabDelete" ||
    command.type === "tabClosePane" ||
    command.type === "tabReplaceRootAgentWithDraft"
  );
}

export { PANE_TAB_HOVER_DELAY_MS } from "./workspace-shell/pane-drag";

/** How long logout waits for the outbox to reach the Server before clearing it. */
const LOGOUT_OUTBOX_WAIT_MS = 5_000;

/**
 * Names the window after the open Tab and Workspace, which the Desktop shell mirrors into the
 * native title for the Window menu, Mission Control and the taskbar.
 */
function documentTitle(title: Accessor<string>) {
  effect(() => {
    document.title = title() || "Stoa";
  });
  onCleanup(() => {
    document.title = "Stoa";
  });
}

function LazyShareApp(props: { initialRoute: NonNullable<ReturnType<typeof shareRoute>> }): Child {
  const environment = signal<Awaited<ReturnType<typeof nativeEnvironment>> | undefined>(undefined);
  void nativeEnvironment()
    .then(environment.set)
    .catch(() => environment.set(null));
  const loaded = signal<{ Page: typeof import("./components/share-app").ShareApp } | null>(null);
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  void import("./components/share-app").then((module) => {
    if (alive) loaded.set({ Page: module.ShareApp });
  });
  return () => {
    const carrier = desktopRelayState(environment());
    if (carrier === "updateRequired") return untrack(() => <AppUpdateRequiredScreen />);
    const ready = loaded();
    return carrier === "ready" && ready ? (
      untrack(() => <ready.Page initialRoute={props.initialRoute} />)
    ) : (
      <LoadingScreen />
    );
  };
}

export function App(): Child {
  // A share link's pages belong to its guest, whoever the browser is; nothing of a member's
  // workspace loads there.
  const share = shareRoute();
  if (share) return <LazyShareApp initialRoute={share} />;
  // An invitation handed to the Android app that the app did not take; nothing of a member's
  // workspace loads there either.
  if (window.location.pathname === APP_INVITATION_PATH) return <AppMissingScreen />;
  return <MemberApp inviteSecret={invitationSecret()} />;
}

function MemberApp(props: { inviteSecret: ReturnType<typeof invitationSecret> }): Child {
  const ownerChanged = (event: StorageEvent) => {
    if (event.key === DRAFT_OWNER && !currentDraftOwner()) reloadPage();
  };
  window.addEventListener("storage", ownerChanged);
  onCleanup(() => window.removeEventListener("storage", ownerChanged));
  const appStarted = performance.now();
  const auth = signal<AuthStatus | null>(null);
  let initialSnapshot: BootstrapSnapshot | null = null;
  const error = signal<string | null>(null);
  /** Counts boot attempts; a retry after a failed start runs the boot effect again. */
  const lostDeviceKey = signal(false);
  const bootAttempt = signal(0);
  const retryBoot = () =>
    batch(() => {
      error.set(null);
      bootAttempt.update((attempt) => attempt + 1);
    });
  const fixture = requestedDevFixture(window.location.search);
  const showsFixture = fixture !== null;
  const authenticated = computed(() => Boolean(auth()?.authenticated));

  effect(() => {
    if (authenticated()) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    // Until this device's own appearance applies, keep the theme the last session used.
    const remembered = storedTheme();
    const applySystemTheme = () =>
      document.documentElement.classList.toggle(
        "dark",
        remembered === "dark" || (remembered !== "light" && media.matches),
      );
    applySystemTheme();
    media.addEventListener("change", applySystemTheme);
    onCleanup(() => media.removeEventListener("change", applySystemTheme));
  });

  effect(() => {
    bootAttempt();
    if (showsFixture) return;
    restoreEnrollmentNotice();
    let current = true;
    onCleanup(() => {
      current = false;
    });
    void resumeKeyInvitation()
      .then(async () => {
        const { status, keyLost } = await loadDeviceSession();
        if (current && keyLost) lostDeviceKey.set(true);
        if (status.authenticated) {
          const snapshot = await api.bootstrap();
          initialSnapshot = snapshot;
          recordTelemetry("app.bootstrap_ready", {
            durationMs: performance.now() - appStarted,
            values: {
              workspaces: snapshot.workspaces.length,
              tabs: snapshot.tabs.length,
            },
            tags: { authenticated: true },
          });
        } else {
          recordTelemetry("app.auth_ready", {
            durationMs: performance.now() - appStarted,
            tags: { authenticated: false },
          });
        }
        if (current) {
          bindTabDevice(status.device?.id ?? null);
          auth.set(status);
        }
      })
      .catch((reason: unknown) => {
        if (current) error.set(messageOf(reason));
      });
  });

  if (import.meta.env.DEV && fixture?.kind === "page")
    return <DevFixturePage page={fixture.page} />;
  if (import.meta.env.DEV && fixture?.kind === "navigation")
    return <WorkspaceShell {...navigationFixtureShell(fixture.state)} onAuthChanged={() => {}} />;

  const openPaneId = signal<string | null>(paneIdFromOpenLocation());
  const registerInBrowser = signal(false);

  /** Which screen shows; the shell stays as long as the same device stays signed in. */
  const screen = computed(() => {
    const status = auth();
    if (error() && !status) return "error";
    if (!status) return "loading";
    if (
      !status.authenticated &&
      !pairingCodeFromPath() &&
      openPaneId() &&
      !registerInBrowser() &&
      browserSupportsStoaApp()
    )
      return "openPane";
    // Only a registered device can approve a new Host, so its link never registers this one.
    if (!status.authenticated && installApprovalCodeFromPath()) return "approveElsewhere";
    if (!status.authenticated || pairingCodeFromPath()) return "registration";
    return "shell";
  });
  return () => {
    switch (screen()) {
      case "error":
        return untrack(() => (
          <FatalError
            message={() => error() ?? ""}
            retry={retryBoot}
            autoRetry
            attempt={bootAttempt}
          />
        ));
      case "loading":
        return untrack(() => <LoadingScreen />);
      case "openPane":
        return untrack(() => (
          <OpenPaneInAppScreen
            paneId={openPaneId.peek() as string}
            onRegisterInBrowser={() => registerInBrowser.set(true)}
          />
        ));
      case "approveElsewhere":
        return untrack(() => <ApproveElsewhereScreen code={installApprovalCodeFromPath() ?? ""} />);
      case "registration":
        return untrack(() => (
          <DeviceRegistrationScreen
            registered={Boolean(auth()?.authenticated)}
            deviceId={auth()?.device?.id}
            lostKeyMessage={
              enrollmentNotice.peek() ?? (lostDeviceKey() ? deviceKeyLostMessage : undefined)
            }
            inviteSecret={props.inviteSecret}
            returnTo={
              openPaneId.peek() ? canonicalOpenPanePath(openPaneId.peek() as string) : undefined
            }
          />
        ));
      default:
        return untrack(() => (
          <WorkspaceShell
            auth={auth as Accessor<AuthStatus>}
            initialSnapshot={initialSnapshot}
            onConsumeOpenPane={() => openPaneId.set(null)}
            onAuthChanged={(status) => {
              bindTabDevice(status.device?.id ?? null);
              auth.set(status);
            }}
          />
        ));
    }
  };
}

export interface WorkspaceShellProps {
  auth: Accessor<AuthStatus> | AuthStatus;
  initialSnapshot: BootstrapSnapshot | null;
  /** Fixed version payload for development fixtures instead of polling `/api/versions`. */
  initialVersions?: Versions | null;
  /** Fixed Host job lists for development fixtures instead of querying Daemons. */
  initialHostJobs?: Record<string, readonly HostJobSummary[]>;
  /** Optional `hostJobs` RPC handler for development fixtures. */
  hostJobsQuery?: typeof api.hostJobs;
  /** Answers the shell's mutations in the page, given the projection they change, instead of the
   * Server; the static demo's. */
  mutationServer?: (sync: ProjectionSync) => MutationServer;
  /** A sign-out, or the signed-in device changed. */
  onAuthChanged: (status: AuthStatus) => void;
  /** Clears the boot `/open?paneId=...` target once the authenticated shell takes ownership. */
  onConsumeOpenPane?: () => void;
  connect?: boolean;
  previewPanes?: boolean;
}

export function WorkspaceShell(props: WorkspaceShellProps): Child {
  const identity = identityStore();
  return (
    <IdentityProvider store={identity}>
      <WorkspaceShellContent {...props} identity={identity} />
    </IdentityProvider>
  );
}

function WorkspaceShellContent(
  props: WorkspaceShellProps & { identity: ReturnType<typeof identityStore> },
): Child {
  const { initialSnapshot, onAuthChanged, connect = true, previewPanes = false, identity } = props;
  const auth = () => (typeof props.auth === "function" ? props.auth() : props.auth);
  const closedItemsOpen = signal(false);
  const hostJobsOpen = signal(false);
  const hostJobsInitialJobId = signal<string | null>(null);
  function openHostJobs(jobId?: string | null) {
    hostJobsInitialJobId.set(jobId ?? null);
    hostJobsOpen.set(true);
  }
  /** The Assistant: a side panel docked as the desktop's last column, a right-edge Drawer on compact
   * screens. */
  const conversationOpen = signal(false);
  /** What a sideways swipe across the compact page pulls open: the workspace drawer and the Assistant. */
  let workspaceDrawerPull: DrawerPull | null = null;
  let conversationDrawerPull: DrawerPull | null = null;
  const titleFor = identity.titleFor;
  const appNotice = appToast();
  const paneDetails = new Map<string, Accessor<{ cwd: string | null; sessionId: string | null }>>();
  const paneDetailsVersion = signal(0);
  const registerPaneDetails = (
    id: string,
    details: Accessor<{ cwd: string | null; sessionId: string | null }>,
  ) => {
    paneDetails.set(id, details);
    paneDetailsVersion.update((value) => value + 1);
    return () => {
      if (paneDetails.get(id) !== details) return;
      paneDetails.delete(id);
      paneDetailsVersion.update((value) => value + 1);
    };
  };
  const paneCwd = (id: string) => {
    paneDetailsVersion();
    return paneDetails.get(id)?.().cwd ?? null;
  };
  // A temporary device cannot approve relinks, so it does not look for them.
  const installs = pendingInstalls(() => connect && auth().device?.kind !== "temporary");
  const deployed = props.initialVersions === undefined ? deployedVersions() : null;
  const keyStatuses = signal<Record<string, HostKeyStatus>>({});
  const { projection, connection, error, reload, sync } = projectionConnection(
    initialSnapshot,
    connect,
    identity.sync,
    installs,
    (since) => {
      refreshTerminalRelay(since);
      refreshAgentRelay(since);
    },
    (id) => {
      const status = keyStatuses()[id];
      return !connect || status === "ready" || status === "rotating";
    },
    deployed?.sync,
  );
  if (connect) {
    onCleanup(startNativeNotifications());
    onCleanup(startAccessActivity());
  }
  const versions = deployed ? deployed.versions : () => props.initialVersions ?? null;
  // A part of this Web that failed to load is offered as a Reload but never reloads by itself: the
  // failure may be the network, and a deployment that removed the code is a newer Web anyway.
  webAutoUpdate(() => reloadRequired() || webBuildChanged(WEB_BUILD, versions()?.web ?? null));
  const installed = installedApp();
  const update = stoaUpdate(versions, installed, appUpdateRelease(installed));
  const initialNavigation = loadNavigationState();
  const launchDaemonId = takeNativeLaunchDaemon();
  const activeDaemonId = signal<string | null>(
    launchDaemonId && untrack(projection)?.daemons[launchDaemonId]
      ? launchDaemonId
      : initialNavigation.activeDaemonId,
  );
  const activeWorkspaceId = signal<string | null>(initialNavigation.activeWorkspaceId);
  const lastWorkspaceByDaemon = new Map(Object.entries(initialNavigation.lastWorkspaceByDaemon));
  const daemons = computed(() => Object.values(projection()?.daemons ?? {}));
  const daemon = computed(() => projection()?.daemons[activeDaemonId() ?? ""] ?? null);
  const hostKeyStatus = computed(() => keyStatuses()[activeDaemonId() ?? ""]);
  const hostKeysReady = computed(
    () => !connect || !activeDaemonId() || hostKeyStatus() === "ready",
  );
  const hostKeepsPanes = computed(() => hostKeysReady() || hostKeyStatus() === "rotating");
  const daemonIds = computed(() =>
    Object.keys(projection()?.daemons ?? {})
      .sort()
      .join(","),
  );
  let keyDeviceId: string | undefined;
  let keyHosts = new Set<string>();
  const hostWork = new Map<string, ReturnType<typeof eventWork>>();
  const enrollmentHosts = new Set<string>();
  let enrollAll = false;

  const enrollment = eventWork(async () => {
    const deviceId = keyDeviceId;
    if (!deviceId) return;
    const hosts = enrollAll ? [undefined] : [...enrollmentHosts];
    enrollAll = false;
    enrollmentHosts.clear();
    let transient: unknown;
    for (const host of hosts) {
      if (keyDeviceId !== deviceId) return;
      try {
        await resumeEnrollmentWork(deviceId, host);
      } catch (error) {
        if (!isTransientEnrollmentFailure(error)) continue;
        transient ??= error;
        if (host) enrollmentHosts.add(host);
        else enrollAll = true;
      }
    }
    if (transient) throw transient;
  }, isTransientEnrollmentFailure);
  const enroll = (id?: string) => {
    if (id) enrollmentHosts.add(id);
    else enrollAll = true;
    enrollment.trigger();
  };

  const reopeningHosts = signal<ReadonlySet<string>>(new Set());
  const reopenWorkspaces = eventWork(async () => {
    const readyHosts = [...keyHosts].filter((id) => keyStatuses.peek()[id] === "ready");
    try {
      if (
        await sync.refreshUnlockedWorkspaces(
          (id) => keyHosts.has(id) && keyStatuses.peek()[id] === "ready",
        )
      ) {
        identity.sync.changed();
      }
      if (readyHosts.length) {
        reopeningHosts.update((previous) => {
          if (!readyHosts.some((id) => previous.has(id))) return previous;
          const next = new Set(previous);
          for (const id of readyHosts) next.delete(id);
          return next;
        });
      }
    } catch (reason) {
      if (!isTransientEnrollmentFailure(reason) && readyHosts.length) {
        reopeningHosts.update((previous) => {
          const next = new Set(previous);
          for (const id of readyHosts) next.delete(id);
          return next;
        });
      }
      throw reason;
    }
  }, isTransientEnrollmentFailure);

  function syncHost(id: string) {
    let work = hostWork.get(id);
    if (!work) {
      work = eventWork(async () => {
        const device = untrack(auth).device;
        if (!device || !keyHosts.has(id)) return;
        const status = await checkHostKeyStatus(
          () => syncHostKeys(id, device),
          () => {
            if (device.id !== keyDeviceId || !keyHosts.has(id)) return;
            keyStatuses.update((previous) =>
              previous[id] === "ready" || previous[id] === "rotating"
                ? previous
                : { ...previous, [id]: "checking" },
            );
          },
        );
        if (device.id !== keyDeviceId || !keyHosts.has(id)) return;
        if (keyStatuses.peek()[id] !== status)
          recordTelemetry("host.key_status", { tags: { daemonId: id, keyStatus: status } });
        keyStatuses.update((previous) =>
          previous[id] === status ? previous : { ...previous, [id]: status },
        );
        if (status === "ready") {
          if (untrack(projection)?.unopenedHosts?.includes(id)) {
            reopeningHosts.update((previous) => {
              if (previous.has(id)) return previous;
              const next = new Set(previous);
              next.add(id);
              return next;
            });
          }
          reopenWorkspaces.trigger();
          hostBecameReady(id);
        } else {
          reopeningHosts.update((previous) => {
            if (!previous.has(id)) return previous;
            const next = new Set(previous);
            next.delete(id);
            return next;
          });
        }
        enroll(id);
      }, isTransientEnrollmentFailure);
      hostWork.set(id, work);
    }
    work.trigger();
  }

  effect(() => {
    const id = auth().device?.id;
    const ids = new Set(daemonIds().split(",").filter(Boolean));
    if (!connect) return;
    if (id !== keyDeviceId) {
      for (const work of hostWork.values()) work.dispose();
      hostWork.clear();
      keyHosts = new Set();
      keyDeviceId = id;
      enrollmentHosts.clear();
      enrollAll = false;
      keyStatuses.set({});
      reopeningHosts.set(new Set());
      if (id) enroll();
    }
    if (!id) return;
    const added = [...ids].filter((host) => !keyHosts.has(host));
    for (const host of keyHosts) {
      if (ids.has(host)) continue;
      hostWork.get(host)?.dispose();
      hostWork.delete(host);
    }
    keyHosts = ids;
    keyStatuses.update((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([host]) => ids.has(host))),
    );
    reopeningHosts.update((previous) => {
      if (![...previous].some((host) => !ids.has(host))) return previous;
      return new Set([...previous].filter((host) => ids.has(host)));
    });
    for (const host of added) syncHost(host);
  });
  onCleanup(
    onHostKeysChanged((id) => {
      if (!connect || !keyDeviceId) return;
      if (id === null) {
        for (const host of keyHosts) syncHost(host);
        enroll();
      } else if (keyHosts.has(id)) {
        syncHost(id);
      } else {
        enroll(id);
      }
    }),
  );
  onCleanup(
    onEnrollmentWork(() => {
      if (connect && keyDeviceId) enroll();
    }),
  );
  onCleanup(() => {
    keyDeviceId = undefined;
    enrollment.dispose();
    reopenWorkspaces.dispose();
    for (const work of hostWork.values()) work.dispose();
  });
  onCleanup(
    configureHostOperations({
      projection: sync.get,
      ready: (id) => !connect || keyStatuses.peek()[id] === "ready",
      require: async (id) => {
        if (!connect) return;
        const device = untrack(auth).device;
        if (!device || !untrack(projection)?.daemons[id]) throw new Error(hostKeyRequired);
        const status = keyStatuses.peek()[id];
        if (status === "ready") return;
        if (status === "rotating") throw new Error(text("shell.hostKey.rotating"));
        if (!status || status === "checking") throw new Error(text("shell.hostKey.checking"));
        throw new Error(hostKeyRequired);
      },
    }),
  );
  const hostJobsSummary = computed(() => {
    const id = activeDaemonId();
    return id ? projection()?.hostJobs[id] : undefined;
  });
  const hostPreviewEnabled = computed(() => Boolean(projection()?.hostPreviewEnabled));
  const sidebarWorkspaceIds = computed(() => {
    const current = projection();
    const daemonId = activeDaemonId();
    return current && daemonId
      ? current.workspaceIndex.workspaceIds.filter(
          (id) => current.workspaces[id]?.daemonId === daemonId,
        )
      : EMPTY_IDS;
  });
  const sidebarPaneOrder = computed(() => {
    const current = projection();
    return current ? navigationPaneOrder(current, sidebarWorkspaceIds()) : EMPTY_IDS;
  });
  const sidebarUnreadQueue = computed(() =>
    attentionQueue(sidebarPaneOrder(), projection()?.agentStatuses ?? {}),
  );
  const sidebarInProgressPanes = computed(() =>
    agentInProgressPanes(sidebarPaneOrder(), projection()?.agentStatuses ?? {}),
  );
  const environment = signal<Awaited<ReturnType<typeof nativeEnvironment>> | undefined>(undefined);
  const relayCarrier = computed(() => desktopRelayState(environment()));
  effect(() => {
    if (connect && relayCarrier() === "ready") onCleanup(untrack(warmTerminalRelay));
  });
  const localDaemonId = () => environment()?.localDaemonId ?? null;
  const nativeBrowser = computed(() =>
    Boolean(environment()?.capabilities.includes("browserPaneV1")),
  );
  const embeddedPreview = computed(() => {
    if (!projection()?.hostPreviewEmbedEnabled) return false;
    const shell = environment();
    return (
      shell?.platform === "macos" ||
      shell?.platform === "windows" ||
      Boolean(shell?.capabilities.includes("previewFrameV1"))
    );
  });
  void nativeEnvironment()
    .then(environment.set)
    .catch(() => environment.set(null));
  const directHostId = computed(() => {
    const id = activeWorkspaceId();
    return id ? projection()?.workspaces[id]?.daemonId : undefined;
  });
  effect(() => {
    const hostId = directHostId();
    const shell = environment();
    if (connect && shell !== undefined && relayCarrier() === "ready")
      onCleanup(untrack(() => warmDirectAgent(hostId, shell)) ?? (() => {}));
  });
  const activeTabId = signal<string | null>(
    initialNavigation.activeWorkspaceId
      ? (initialNavigation.lastTabByWorkspace[initialNavigation.activeWorkspaceId] ?? null)
      : null,
  );
  const { paneDrag, startPaneDrag, paneDragCallbacks, cancelPaneDrag } = paneDragAcrossTabs(
    (tabId) => activeTabId.set(tabId),
  );
  const lastTabByWorkspace = new Map<string, string>(
    Object.entries(initialNavigation.lastTabByWorkspace),
  );
  function tabForWorkspace(workspace: Workspace | null | undefined, activeId: string | null) {
    if (!workspace) return null;
    if (activeId && workspace.tabIds.includes(activeId)) return activeId;
    const remembered = lastTabByWorkspace.get(workspace.id);
    if (remembered && workspace.tabIds.includes(remembered)) return remembered;
    return workspace.tabIds[0] ?? null;
  }
  const compact = computed(() => compactLayout());
  const coarse = computed(() => coarsePointer());
  const {
    sidebarWidth,
    sidebarResizing,
    sidebarCollapsed,
    setSidebarCollapsed,
    startSidebarResize,
    resizeSidebarWithKeyboard,
    resetSidebarWidth,
  } = sidebarResize();
  const conversationWidth = conversationResize();
  const { selected: selectedPanes, selectPane: setFocusedPaneId } = paneSelection(
    () => projection()?.tabs,
    initialNavigation.paneSelection,
    (tabId) => Boolean(sync.get()?.tabs[tabId]),
  );
  const pendingFocusTarget = signal<FocusTarget | null>(null);
  const setPendingFocusTarget = (
    change: FocusTarget | null | ((current: FocusTarget | null) => FocusTarget | null),
  ) =>
    typeof change === "function"
      ? pendingFocusTarget.update(change)
      : pendingFocusTarget.set(change);
  const focusRequestPaneId = signal<string | null>(null);
  const mobileNavigation = signal<"workspace" | "panes" | null>(null);
  const windowLocation = () => ({
    daemonId: activeDaemonId(),
    workspaceId: activeWorkspaceId(),
    tabId: activeTabId(),
  });
  type WindowLocation = ReturnType<typeof windowLocation>;
  const sameWindowLocation = (a: WindowLocation, b: WindowLocation) =>
    a.daemonId === b.daemonId && a.workspaceId === b.workspaceId && a.tabId === b.tabId;
  type ClosingLocation = {
    start: WindowLocation;
    command: CloseCommand;
    reconciled?: WindowLocation;
  };
  const closingLocations = new Set<ClosingLocation>();
  const confirmClose = closeConfirmation();
  const confirmUnsavedClose = unsavedCloseConfirmation();
  const closeSaveError = signal<{ files: readonly UnwrittenFile[]; run: () => void } | null>(null);
  /** A navigation target such as a notification can be on another Daemon. */
  function selectLocation(workspaceId: string, tabId: string | null) {
    const ownerId = untrack(projection)?.workspaces[workspaceId]?.daemonId;
    if (ownerId) activeDaemonId.set(ownerId);
    activeWorkspaceId.set(workspaceId);
    activeTabId.set(tabId);
  }
  const daemonSelection: DaemonSelection = {
    daemon,
    daemons,
    localId: localDaemonId,
    connection,
    maintenance: () => {
      const id = activeDaemonId();
      return id ? hostMaintenanceLabel(versions(), id) : null;
    },
    onError: (reason) => setMutationError(messageOf(reason)),
    onSelect: (id) => {
      const current = untrack(projection);
      if (!current?.daemons[id] || id === activeDaemonId.peek()) return;
      batch(() => {
        activeDaemonId.set(id);
        pendingFocusTarget.set(null);
        focusRequestPaneId.set(null);
      });
    },
  };
  const nativeDaemonSelection = (event: Event) => {
    const id = nativeDaemonId((event as CustomEvent<unknown>).detail);
    if (id) daemonSelection.onSelect(id);
  };
  window.addEventListener(NATIVE_DAEMON_SELECTION_EVENT, nativeDaemonSelection);
  onCleanup(() => window.removeEventListener(NATIVE_DAEMON_SELECTION_EVENT, nativeDaemonSelection));
  const history = navigationHistory({
    projection,
    daemonId: activeDaemonId,
    workspaceId: activeWorkspaceId,
    tabId: activeTabId,
    paused: () => Boolean(paneDrag()),
    onNavigate: (location) =>
      batch(() => {
        if (location.workspaceId === null) {
          activeDaemonId.set(location.daemonId);
          activeWorkspaceId.set(null);
          activeTabId.set(null);
        } else selectLocation(location.workspaceId, location.tabId);
        pendingFocusTarget.set(null);
        focusRequestPaneId.set(null);
        mobileNavigation.set(null);
      }),
  });
  function historyLocationTitle(location: HistoryDestination) {
    if (location === "settings") return text("shell.settings.title");
    const current = untrack(projection);
    if (location.workspaceId === null) return current?.daemons[location.daemonId]?.name ?? "";
    const workspace = current?.workspaces[location.workspaceId];
    const tab = location.tabId ? current?.tabs[location.tabId] : null;
    return [
      workspace ? titleFor(workspace.id, workspaceFallbackTitle(workspace.name)) : "",
      tab ? tabTitle(tab, titleFor, untrack(hostAgents).labels) : "",
    ]
      .filter(Boolean)
      .join(" / ");
  }
  const {
    settingsRoute,
    navigateSettings,
    openSettings,
    exitSettings,
    backSettings,
    forwardSettings,
    canForwardSettings,
    upSettings,
    canReopenSettings,
    forgetSettingsForward,
  } = createSettingsRoute();
  effect(() => {
    activeDaemonId();
    activeWorkspaceId();
    activeTabId();
    forgetSettingsForward();
  });
  const workspaceHistory = {
    back: history.back,
    forward: (): HistoryDestination | undefined =>
      canReopenSettings() && !paneDrag() ? "settings" : history.forward(),
    go(direction: -1 | 1) {
      if (direction === 1 && canReopenSettings() && !untrack(paneDrag)) {
        mobileNavigation.set(null);
        forwardSettings();
      } else history.go(direction);
    },
  };
  const settingsOpen = computed(() => Boolean(settingsRoute()));
  const page = computed(() => (settingsOpen() ? "settings" : "workspace"));

  let painted = false;
  effect(() => {
    const current = projection();
    if (!current || painted) return;
    painted = true;
    const frame = window.requestAnimationFrame(() => {
      recordTelemetry("app.workspace_painted", {
        durationMs: performance.now(),
        values: { workspaces: Object.keys(current.workspaces).length },
      });
    });
    onCleanup(() => window.cancelAnimationFrame(frame));
  });
  const mobileNavOpen = () => mobileNavigation() === "workspace";
  const setMobileNavOpen = (open: boolean) => mobileNavigation.set(open ? "workspace" : null);
  const railHidden = computed(() => !compact() && sidebarCollapsed());
  effect(() => {
    if (!compact()) untrack(() => mobileNavigation.set(null));
  });

  const goForward = () => workspaceHistory.go(1);
  desktopMouseNavigation(goForward);
  nativeBack({
    enabled: () => Boolean(settingsRoute() || history.back() || paneDrag()),
    priority: 0,
    forward: goForward,
    available: () => true,
    dismiss: () => {
      if (untrack(settingsRoute)) backSettings();
      else if (untrack(paneDrag)) cancelPaneDrag();
      else history.go(-1);
    },
  });

  const closeHistory = closeNavigation();
  effect(() => {
    const current = projection();
    if (!current) return;
    const daemonId = activeDaemonId();
    const workspaceId = activeWorkspaceId();
    const tabId = activeTabId();
    const selection = selectedPanes();
    const dragging = paneDrag();
    untrack(() => {
      const savedWorkspace = workspaceId ? current.workspaces[workspaceId] : undefined;
      let nextDaemon = daemonId;
      if (!nextDaemon || !current.daemons[nextDaemon]) {
        const first = current.workspaceIndex.workspaceIds
          .map((id) => current.workspaces[id]?.daemonId)
          .find((id) => id && current.daemons[id]);
        const saved = savedWorkspace?.daemonId;
        nextDaemon =
          (saved && current.daemons[saved] ? saved : first) ??
          orderedDaemons(daemons())[0]?.id ??
          null;
      }
      if (
        connect &&
        nextDaemon &&
        keyStatuses.peek()[nextDaemon] !== "ready" &&
        keyStatuses.peek()[nextDaemon] !== "rotating"
      ) {
        if (nextDaemon !== daemonId) activeDaemonId.set(nextDaemon);
        return;
      }
      const target =
        !dragging && nextDaemon && nextDaemon === daemonId
          ? closeHistory.afterRemoval(current, nextDaemon, workspaceId, tabId, compact())
          : undefined;
      const remembered = nextDaemon ? lastWorkspaceByDaemon.get(nextDaemon) : undefined;
      let nextWorkspace = target?.workspaceId ?? workspaceId;
      if (!target?.workspaceId && (!nextDaemon || savedWorkspace?.daemonId !== nextDaemon)) {
        nextWorkspace =
          remembered && current.workspaces[remembered]?.daemonId === nextDaemon
            ? remembered
            : (current.workspaceIndex.workspaceIds.find(
                (id) => current.workspaces[id]?.daemonId === nextDaemon,
              ) ?? null);
      }
      const workspace = nextWorkspace ? current.workspaces[nextWorkspace] : null;
      const nextTab = tabForWorkspace(workspace, target?.tabId ?? tabId);
      if (!dragging) {
        const paneId = target?.paneId ?? (nextTab ? selection[nextTab]?.paneId : null);
        closeHistory.record(current, nextWorkspace, nextTab, paneId ?? null);
      }
      if (nextDaemon && nextWorkspace) lastWorkspaceByDaemon.set(nextDaemon, nextWorkspace);
      for (const [id, item] of lastWorkspaceByDaemon) {
        if (
          !current.daemons[id] ||
          ((!connect || keyStatuses.peek()[id] === "ready") &&
            current.workspaces[item]?.daemonId !== id)
        )
          lastWorkspaceByDaemon.delete(id);
      }
      if (nextWorkspace && nextTab) lastTabByWorkspace.set(nextWorkspace, nextTab);
      for (const [id, tab] of lastTabByWorkspace) {
        if (current.workspaces[id] && !current.workspaces[id]?.tabIds.includes(tab))
          lastTabByWorkspace.delete(id);
      }
      const previous = { daemonId, workspaceId, tabId };
      for (const close of closingLocations) {
        if (!sameWindowLocation(close.start, previous)) continue;
        const removed =
          target ||
          (close.command.type === "workspaceDelete"
            ? workspaceId === close.command.workspaceId && !savedWorkspace
            : tabId === close.command.tabId && !current.tabs[tabId]);
        if (removed)
          close.reconciled = { daemonId: nextDaemon, workspaceId: nextWorkspace, tabId: nextTab };
      }
      batch(() => {
        if (nextDaemon !== daemonId) activeDaemonId.set(nextDaemon);
        if (nextWorkspace !== workspaceId) activeWorkspaceId.set(nextWorkspace);
        if (nextTab !== tabId) activeTabId.set(nextTab);
        if (target?.paneId) setFocusedPaneId(target.paneId);
      });
    });
  });

  effect(() => {
    const current = projection();
    if (!current || paneDrag()) return;
    const daemonId = activeDaemonId();
    const workspaceId = activeWorkspaceId();
    const tabId = activeTabId();
    const selection = selectedPanes();
    const workspace = workspaceId ? current.workspaces[workspaceId] : null;
    if (workspaceId && (!workspace || workspace.daemonId !== daemonId)) return;
    if (workspace?.tabIds.length && (!tabId || !workspace.tabIds.includes(tabId))) return;
    const routing = sync.get();
    const validLastTabs = Object.fromEntries(
      [...lastTabByWorkspace].filter(([id, tab]) => routing?.workspaces[id]?.tabIds.includes(tab)),
    );
    const validPaneSelection = Object.fromEntries(
      Object.entries(selection).filter(([id, item]) => {
        const tab = routing?.tabs[id];
        return Boolean(tab && (!item.paneId || tab.panes[item.paneId]));
      }),
    );
    saveNavigationState({
      activeDaemonId: daemonId,
      activeWorkspaceId: workspaceId,
      lastWorkspaceByDaemon: Object.fromEntries(lastWorkspaceByDaemon),
      lastTabByWorkspace: validLastTabs,
      paneSelection: validPaneSelection,
    });
  });

  const { retainedTabIds, busyTabIds, reportPaneBusy } = retainedTabs(projection, activeTabId, () =>
    Boolean(paneDrag()),
  );

  const focusPaneListener = (event: Event) => {
    if (!untrack(projection)) return;
    pendingFocusTarget.set({ paneId: (event as CustomEvent<{ paneId: string }>).detail.paneId });
  };
  window.addEventListener("stoa-focus-pane", focusPaneListener);
  onCleanup(() => window.removeEventListener("stoa-focus-pane", focusPaneListener));

  effect(() => {
    const current = projection();
    const target = pendingFocusTarget();
    if (!current || !target) return;
    const isCompact = compact();
    const isCoarse = coarse();
    const selection = selectedPanes();
    untrack(() => {
      const resolved = resolveFocusTarget(current, target);
      if (!resolved) return;
      const targetPaneId = target.paneId ?? selection[resolved.tabId]?.paneId ?? resolved.paneId;
      // A touch screen opens its on-screen keyboard only when the user taps a field; with a
      // hardware keyboard in use the target takes keyboard focus as on the desktop.
      const tapToFocus = isCompact || (isCoarse && !usingHardwareKeyboard());
      batch(() => {
        selectLocation(resolved.workspaceId, resolved.tabId);
        if (targetPaneId) setFocusedPaneId(targetPaneId);
        focusRequestPaneId.set(tapToFocus ? null : targetPaneId);
        mobileNavigation.set(null);
        pendingFocusTarget.set(null);
      });
    });
  });

  const openDeepLink = (target: ResolvedFocusTarget) => {
    exitSettings();
    batch(() => {
      selectLocation(target.workspaceId, target.tabId);
      pendingFocusTarget.set(null);
      focusRequestPaneId.set(null);
      setFocusedPaneId(target.paneId);
      mobileNavigation.set(null);
    });
  };
  const handleMissingDeepLink = () => {
    if (!untrack(settingsRoute)) exitSettings();
    appNotice.show(text("shell.openPane.missing"), undefined, undefined, 6_000);
  };
  const deepLinkHostsSettled = computed(() => {
    if (!connect) return true;
    const current = projection();
    if (!current) return false;
    const statuses = keyStatuses();
    const reopening = reopeningHosts();
    return Object.keys(current.daemons).every((id) => {
      const status = statuses[id];
      if (!status || status === "checking") return false;
      return status !== "ready" || !reopening.has(id);
    });
  });

  // A direct browser or Desktop launcher visit to `/open?paneId=...` uses the same router.
  // Use `appUrlOpen` rather than `launchUrl` so revisiting the same link in the same tab is not
  // deduplicated by Android's `ROUTED_LAUNCH_KEY` reload guard (direct `/open` cleans itself to `/`).
  if (paneIdFromOpenLocation() && !peekPendingDeepLink()) {
    publishDeepLink(window.location.href, "appUrlOpen");
  }
  props.onConsumeOpenPane?.();
  deepLinkRouting(
    projection,
    () => reload(true),
    openDeepLink,
    handleMissingDeepLink,
    deepLinkHostsSettled,
  );

  const { settings, save: saveDeviceSettings } = deviceSettings();
  appliedTheme(settings);

  const { mutations, mutationActivity, mutate, mutationError, setMutationError, reserveClose } =
    workspaceMutations({
      sync,
      connect,
      connection,
      setPendingFocusTarget,
      server: props.mutationServer?.(sync),
    });
  onCleanup(
    configureHostPreview({
      previewEnabled: () => untrack(hostPreviewEnabled),
      browserPanes: nativeBrowser,
      // Only a device with browser Panes shows the setting; the rest keep the default.
      linkTarget: () => (untrack(nativeBrowser) ? untrack(settings).webLinks : "pane"),
      localDaemonId: () => untrack(localDaemonId),
      // Read reactively: link menus follow the native handshake.
      fileManager: (daemonId) =>
        localDaemonId() === daemonId ? fileManagerForEnvironment(environment()) : null,
      openPane: (daemonId, paneId, url) => {
        if (!untrack(embeddedPreview) && !untrack(nativeBrowser)) return false;
        void splitPreview(daemonId, paneId, url).catch((reason) =>
          setMutationError(messageOf(reason)),
        );
        return true;
      },
      openWebPane: (daemonId, paneId, url) => {
        if (!untrack(nativeBrowser)) return false;
        void splitPreview(daemonId, paneId, "about:blank", url).catch((reason) =>
          setMutationError(messageOf(reason)),
        );
        return true;
      },
      onError: (reason) => setMutationError(messageOf(reason)),
    }),
  );
  const requestFocus = (target: FocusTarget) => pendingFocusTarget.set(target);
  announceHostUpgrades(activeDaemonId, versions, (id, version) =>
    appNotice.show(
      text("shell.update.hostUpdated", { version }),
      text("shell.update.details"),
      () => navigateSettings(hostSettingsPath(id)),
      8_000,
    ),
  );
  const openConversationHostSettings = (hostId: string) => {
    if (compact()) conversationOpen.set(false);
    navigateSettings(hostSettingsPath(hostId));
  };
  /** Shows a Pane the conversation names; on a compact screen the Drawer gives way to it. */
  const showConversationPane = (paneId: string) => {
    if (compact()) conversationOpen.set(false);
    requestFocus({ paneId });
  };
  // The companion asks to show a Pane. The Server sends that only to the person's current device
  // (the voice device, or the one that sent the latest message), so it follows even with the
  // conversation closed, as long as this screen is shown and on that Host.
  onCleanup(
    onConversationShowPane((daemonId, paneId) => {
      if (daemonId === activeDaemonId.peek() && document.visibilityState === "visible")
        showConversationPane(paneId);
    }),
  );
  const setHandled = (paneId: string, handled: boolean) =>
    setOutcomeHandled({
      paneId,
      handled,
      current: (id) => sync.get()?.agentStatuses[id],
      apply: (status) => {
        const current = sync.get();
        if (current) sync.update(updateAgentStatus(current, status));
      },
      send: connect ? api.handleAgentOutcome : undefined,
    });
  const setRead = (paneId: string, read: boolean) =>
    setOutcomeRead({
      paneId,
      read,
      current: (id) => sync.get()?.agentStatuses[id],
      apply: (status) => {
        const current = sync.get();
        if (current) sync.update(updateAgentStatus(current, status));
      },
      send: connect ? api.setAgentOutcomeRead : undefined,
    });
  const setNotifications = (paneId: string, notifications: "all" | "questions") =>
    setPaneNotifications({
      paneId,
      notifications,
      current: (id) => sync.get()?.agentStatuses[id],
      apply: (status) => {
        const current = sync.get();
        if (current) sync.update(updateAgentStatus(current, status));
      },
      send: connect ? api.setPaneNotifications : undefined,
    });
  const handleFocusRequestHandled = (paneId: string) =>
    focusRequestPaneId.update((current) => (current === paneId ? null : current));

  const reportedCommands = computed(() => projection()?.terminalCommands);
  const terminalCommands = computed(() => terminalCommandsByPane(reportedCommands() ?? {}));
  const reportedAgents = computed(() => projection()?.hostAgents);
  const hostAgents = computed(() => hostAgentsState(reportedAgents() ?? {}));
  const reportedDirectories = computed(() => projection()?.terminalDirectories);
  effect(() => publishTerminalDirectories(terminalDirectoriesByPane(reportedDirectories() ?? {})));
  const reorderWorkspace = (id: string, position: number) => {
    const current = untrack(projection);
    const ids = untrack(sidebarWorkspaceIds);
    const target = ids[position];
    if (!current || !target || target === id || !ids.includes(id)) return;
    // The Server receives the position in the device's full index, including other Daemons.
    const index = current.workspaceIndex.workspaceIds.indexOf(target);
    return mutate({ type: "workspaceReorder", workspaceId: id, position: index }, [
      { aggregate: { type: "workspaceIndex" }, expectedRevision: current.workspaceIndex.revision },
    ]);
  };
  const workspace = computed(() => {
    const id = activeWorkspaceId();
    return id ? (projection()?.workspaces[id] ?? null) : null;
  });
  const tabIds = computed(() => {
    const current = workspace();
    return current ? movedTabIds(current) : EMPTY_IDS;
  });
  const reorderWorkspaceTab = (selectedWorkspace: Workspace, id: string, position: number) => {
    return mutate({ type: "tabReorder", workspaceId: selectedWorkspace.id, tabId: id, position }, [
      {
        aggregate: { type: "workspace", id: selectedWorkspace.id },
        expectedRevision: selectedWorkspace.revision,
      },
    ]);
  };
  const reorderTab = (id: string, position: number) => {
    const current = untrack(workspace);
    if (current) return reorderWorkspaceTab(current, id, position);
  };
  const selectedTabId = computed(() => tabForWorkspace(workspace(), activeTabId()));
  /** Opens a Workspace the person picks, which replaces any focus still waiting to land. */
  const selectWorkspace = (id: string) =>
    batch(() => {
      activeWorkspaceId.set(id);
      pendingFocusTarget.set(null);
    });
  /** Moves a Tab to another Workspace of its Host or into a new one. The window showing the Tab
   * follows it there once the move is in the projection, unless the person goes elsewhere first. */
  const moveTabToWorkspace = (source: Workspace, tabId: string, target: TabDropTarget) => {
    const current = untrack(projection);
    const from = current?.workspaces[source.id];
    const moving = current?.tabs[tabId];
    if (!current || !from || !moving) return;
    let command: MutationCommand;
    let destination: string;
    let arrival: NonNullable<MutationRequest["preconditions"]>[number];
    if (target.kind === "new") {
      // A retried move keeps the new Workspace ID of the one still queued.
      const created = mutations.canonical({
        type: "tabMoveToNewWorkspace",
        workspaceId: from.id,
        tabId,
        newWorkspaceId: uuidV7(),
        name: nextWorkspaceName(Object.values(current.workspaces).map((item) => item.name)),
      } as const);
      command = created;
      destination = created.newWorkspaceId;
      arrival = {
        aggregate: { type: "workspaceIndex" },
        expectedRevision: current.workspaceIndex.revision,
      };
    } else {
      const to = current.workspaces[target.workspaceId];
      if (!to) return;
      command = {
        type: "tabMoveToWorkspace",
        workspaceId: from.id,
        tabId,
        targetWorkspaceId: to.id,
        position: target.position,
      };
      destination = to.id;
      arrival = { aggregate: { type: "workspace", id: to.id }, expectedRevision: to.revision };
    }
    const shown = untrack(activeWorkspaceId) === from.id && untrack(selectedTabId) === tabId;
    const follow = shown ? { workspaceId: destination, tabId } : null;
    if (follow) requestFocus(follow);
    let applied = false;
    const sent = mutate(
      command,
      [
        { aggregate: { type: "workspace", id: from.id }, expectedRevision: from.revision },
        { aggregate: { type: "tab", id: tabId }, expectedRevision: moving.revision },
        arrival,
      ],
      false,
      () => {
        applied = true;
      },
    );
    // A move that fails for good leaves no focus waiting for a Tab that never arrives; one still
    // queued for a retry keeps it.
    if (follow)
      void sent.then(() => {
        const key = mutationKey(command);
        const queued = pendingMutations().some((request) => mutationKey(request.command) === key);
        if (!applied && !queued)
          pendingFocusTarget.update((pending) => (pending === follow ? null : pending));
      });
    showTabMove({ tabId, from: from.id, target }, sent);
    return sent;
  };
  const tab = computed(() => {
    const id = selectedTabId();
    return id ? (projection()?.tabs[id] ?? null) : null;
  });
  effect(() => {
    const current = tab();
    if (mobileNavigation() === "panes" && !current) {
      untrack(() => mobileNavigation.set(null));
    }
  });
  const focusedPaneId = computed(() => {
    const current = tab();
    return current ? (selectedPanes()[current.id]?.paneId ?? null) : null;
  });
  const nextSidebarAttentionPane = computed(() => {
    const from = page() === "workspace" ? focusedPaneId() : null;
    const next = nextAttentionPane(sidebarPaneOrder(), projection()?.agentStatuses ?? {}, from);
    return next === from ? null : next;
  });
  const canAdvanceSidebarAttention = () => nextSidebarAttentionPane() !== null;
  const nextSidebarAttention = () => runShortcut("nextAttention");
  const paneCommandQueue = createPaneCommandQueue(
    (paneId) => untrack(focusedPaneId) === paneId && untrack(page) === "workspace",
  );
  effect(() => {
    const pending = paneCommandQueue.pending();
    if (pending && (focusedPaneId() !== pending.paneId || page() !== "workspace")) {
      untrack(paneCommandQueue.clear);
    }
  });

  function runPaneTool(paneId: string, action: AgentPaneCommand) {
    const current = untrack(projection);
    const target = current && resolveFocusTarget(current, { paneId });
    if (!target) return;
    batch(() => {
      openDeepLink(target);
      if (action !== "search" && !untrack(compact) && (!untrack(coarse) || usingHardwareKeyboard()))
        focusRequestPaneId.set(paneId);
      paneCommandQueue.request(paneId, action);
    });
  }

  /** What this screen shows on the current Host, for the conversation's "this" and "here". */
  const conversationScreen = computed(() => {
    const current = workspace();
    if (!current || current.daemonId !== activeDaemonId()) return null;
    return {
      workspaceId: current.id,
      tabId: selectedTabId() ?? null,
      paneId: focusedPaneId() ?? null,
    };
  });
  followVoiceScreen(() => {
    const screen = conversationScreen();
    const daemonId = activeDaemonId();
    return screen && daemonId ? { daemonId, screen } : null;
  });
  /** Whether an answer's Pane link names a Pane this screen can show. */
  const knownPane = (paneId: string) => {
    const current = projection();
    return Boolean(current && resolveFocusTarget(current, { paneId }));
  };
  const revealSidebar = () => (railHidden() ? () => setSidebarCollapsed(false) : undefined);
  const revealConversation = () =>
    daemon() && !conversationOpen() ? () => conversationOpen.set(true) : undefined;

  function createWorkspace() {
    const current = untrack(projection);
    const host = untrack(daemon);
    if (!current || !host || mutations.busy("workspaceIndex")) return;
    void mutate(
      {
        type: "workspaceCreate",
        workspaceId: uuidV7(),
        daemonId: host.id,
        name: nextWorkspaceName(Object.values(current.workspaces).map((item) => item.name)),
        tabId: uuidV7(),
        paneId: uuidV7(),
      },
      [
        {
          aggregate: { type: "workspaceIndex" },
          expectedRevision: current.workspaceIndex.revision,
        },
      ],
    );
  }

  function createTabIn(
    current: Workspace,
    fromTab?: string,
    target: PaneCreateTarget = "terminal",
  ) {
    if (mutations.busy(`workspace:${current.id}`)) return;
    const currentProjection = untrack(projection);
    const sourceTabId = fromTab ?? tabForWorkspace(current, untrack(activeTabId));
    const sourceTab = sourceTabId ? currentProjection?.tabs[sourceTabId] : undefined;
    const sourcePaneId = sourceTab
      ? (untrack(selectedPanes)[sourceTab.id]?.paneId ??
        paneIdsInLayout(sourceTab.layout)[0] ??
        null)
      : null;
    const content = paneCreationContent(target);
    const name =
      content?.type === "agentDraft"
        ? agentProviderLabel(content.provider, untrack(hostAgents).labels)
        : content?.type === "git"
          ? paneKindNames.git
          : content?.type === "hostPreview"
            ? paneKindNames.browser
            : "Terminal";
    const tabId = uuidV7();
    const paneId = uuidV7();
    requestFocus({ workspaceId: current.id, tabId, paneId });
    void mutate(
      {
        type: "tabCreate",
        workspaceId: current.id,
        tabId,
        paneId,
        name,
        sourcePaneId,
        ...(content ? { content } : {}),
      },
      [{ aggregate: { type: "workspace", id: current.id }, expectedRevision: current.revision }],
    );
  }

  function createTab(target: PaneCreateTarget = "terminal") {
    const current = untrack(workspace);
    if (current) createTabIn(current, undefined, target);
  }

  let closeOrder = 0;
  let shownClose = 0;
  async function closeItem(
    item: WorkspaceItem,
    throwOnFailure = false,
    discard: DiscardFiles = [],
  ) {
    const current = untrack(projection);
    if (!current) return;
    const command = closeMutation(item);
    const releasePending = reserveClose(command);
    if (!releasePending) return;
    const order = ++closeOrder;
    const location: ClosingLocation = {
      command,
      start: untrack(windowLocation),
    };
    const priorTab = untrack(tab);
    const priorPaneId = untrack(focusedPaneId);
    const onScreen =
      item.kind === "workspace"
        ? location.start.workspaceId === item.workspace.id
        : item.kind === "tab"
          ? priorTab?.id === item.tab.id
          : priorPaneId === item.paneId;
    const [id, fallback] = itemIdentity(item, untrack(hostAgents).labels, titleFor);
    const name = titleFor(id, fallback);
    closingLocations.add(location);
    closeSaveError.set(null);
    if (mobileNavigation.peek() === "panes") mobileNavigation.set(null);
    try {
      const prepared = await prepareWorkspaceClose({
        command,
        projection: () => untrack(projection),
        discard,
        confirm: (work) => confirmClose.ask(name, work),
        confirmUnsaved: (files) => confirmUnsavedClose.ask(name, files),
        saveFailed: (files) =>
          closeSaveError.set({
            files,
            run: () => void closeItem(item, false, files),
          }),
      });
      if (!prepared) return;
      await closeWorkspaceItem(
        mutate,
        prepared.projection,
        prepared.item,
        (closedItemId) => {
          const after = untrack(projection);
          const now = untrack(windowLocation);
          const stillThere =
            sameWindowLocation(now, location.start) ||
            Boolean(location.reconciled && sameWindowLocation(now, location.reconciled));
          if (onScreen && stillThere) mobileNavigation.set(null);
          if (
            after &&
            stillThere &&
            priorTab &&
            priorPaneId &&
            untrack(page) === "workspace" &&
            !after.tabs[priorTab.id]?.panes[priorPaneId]
          ) {
            const currentPaneId = untrack(focusedPaneId);
            const focusedElementPane =
              document.activeElement?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
            if (!focusedElementPane || focusedElementPane === priorPaneId) {
              if (currentPaneId) requestFocus({ paneId: currentPaneId });
            }
          }
          if (order < shownClose) return;
          shownClose = order;
          if (!prepared.undoable) {
            appNotice.dismiss();
            return;
          }
          const [closeBefore = "", closeAfter = ""] = text("shell.closeNotice.closed", {
            name: "\0",
          }).split("\0");
          appNotice.show(
            { before: closeBefore, subject: name, after: closeAfter },
            text("shell.closeNotice.undo"),
            () => {
              void restoreClosedItem(closedItemId).catch((reason) =>
                setMutationError(messageOf(reason)),
              );
            },
            8_000,
          );
        },
        prepared.validate,
      );
    } catch (reason) {
      setMutationError(messageOf(reason));
      if (throwOnFailure) throw reason;
    } finally {
      closingLocations.delete(location);
      releasePending();
    }
  }

  const closeWorkspace = (workspace: Workspace) => void closeItem({ kind: "workspace", workspace });
  const closeTab = (tab: Tab) => void closeItem({ kind: "tab", tab });
  const closePane = (tab: Tab, paneId: string, throwOnFailure = false, discard = false) =>
    closeItem({ kind: "pane", tab, paneId }, throwOnFailure, discard ? "all" : []);

  function menuContext(item: WorkspaceItem, horizontal: boolean): ItemCommandContext {
    const current = projection();
    if (!current) throw new Error("Missing workspace projection");
    const agents = hostAgents();
    const daemonId = itemWorkspace(item, current).daemonId;
    paneDetailsVersion();
    return {
      projection: current,
      compact: compact(),
      coarsePointer: coarse(),
      horizontal,
      nativeBrowser: nativeBrowser(),
      fileManager: localDaemonId() === daemonId ? fileManagerForEnvironment(environment()) : null,
      runTool: runPaneTool,
      agents: agents.inventories[daemonId]?.agents.filter(
        (agent) => agent.enabled && agent.available,
      ),
      labels: agents.labels,
      details: item.kind === "pane" ? paneDetails.get(item.paneId)?.() : undefined,
      share: (paneId) => {
        mobileNavigation.set(null);
        requestPaneShare(paneId);
      },
      edit: (id, fallback) => {
        mobileNavigation.set(null);
        identity.edit(id, fallback);
      },
      titleFor,
      busy: mutationActivity.busy,
      closing: (target) => mutationActivity.pending(closeMutation(target)),
      close: (target) => void closeItem(target),
      createTab: (owner, tabId) => {
        mobileNavigation.set(null);
        createTabIn(owner, tabId);
      },
      reopen: () => {
        mobileNavigation.set(null);
        void reopenLastClosedItem();
      },
      moveTab: reorderWorkspaceTab,
      moveTabToWorkspace,
      createPane: (...args) => {
        mobileNavigation.set(null);
        createPane(...args);
      },
      setHandled,
      setRead,
      setNotifications,
    };
  }

  const { updatePaneDrag, finishPaneDrag } = paneDragCallbacks({
    activeTabId: () => untrack(activeTabId),
    workspace: () => untrack(workspace),
    currentProjection: () => untrack(projection),
    labels: () => untrack(hostAgents).labels,
    requestFocus,
    mutate,
  });

  function createPane(
    source: Tab,
    paneId: string,
    axis: "horizontal" | "vertical" = "horizontal",
    target: PaneCreateTarget = "terminal",
  ) {
    if (mutations.busy(`tab:${source.id}`)) return;
    const newPaneId = uuidV7();
    requestFocus({ tabId: source.id, paneId: newPaneId });
    const content = paneCreationContent(target);
    void mutate(
      {
        type: "tabSplitPane",
        tabId: source.id,
        paneId,
        newPaneId,
        axis,
        ratio: 5000,
        ...(content ? { content } : {}),
      },
      [{ aggregate: { type: "tab", id: source.id }, expectedRevision: source.revision }],
    );
  }

  async function splitPreview(
    daemonId: string,
    paneId: string,
    url: string,
    launchAddress?: string,
  ) {
    const current = untrack(projection);
    const target = current && resolveFocusTarget(current, { paneId });
    if (!current || !target || current.workspaces[target.workspaceId]?.daemonId !== daemonId)
      throw new Error(text("shell.preview.paneMissing"));
    const source = current.tabs[target.tabId];
    if (!source) throw new Error(text("shell.preview.tabMissing"));
    if (mutations.busy(`tab:${source.id}`)) throw new Error(text("shell.preview.paneBusy"));
    const newPaneId = uuidV7();
    requestFocus({ tabId: source.id, paneId: newPaneId });
    if (launchAddress) browserLaunchAddresses.set(newPaneId, launchAddress);
    try {
      await mutate(
        {
          type: "tabSplitPane",
          tabId: source.id,
          paneId,
          newPaneId,
          axis: "horizontal",
          ratio: 5000,
          content: { type: "hostPreview", url },
        },
        [{ aggregate: { type: "tab", id: source.id }, expectedRevision: source.revision }],
        true,
      );
    } catch (reason) {
      browserLaunchAddresses.delete(newPaneId);
      throw reason;
    }
  }

  async function restoreClosedItem(id: string) {
    const before = new Set(
      Object.values(untrack(projection)?.tabs ?? {}).flatMap((item) => Object.keys(item.panes)),
    );
    await mutate({ type: "closedItemRestore", closedItemId: id }, [], true);
    const restored = (await reload().catch(() => undefined)) ?? untrack(projection);
    if (restored) {
      const targetTab = Object.values(restored.tabs).find((item) =>
        Object.keys(item.panes).some((paneId) => !before.has(paneId)),
      );
      if (targetTab) {
        exitSettings();
        requestFocus({
          workspaceId: targetTab.workspaceId,
          tabId: targetTab.id,
          paneId: Object.keys(targetTab.panes).find((paneId) => !before.has(paneId)),
        });
      }
    }
  }

  let reopeningClosedItem = false;
  async function reopenLastClosedItem() {
    if (reopeningClosedItem) return;
    reopeningClosedItem = true;
    try {
      // Wait for any in-flight close (e.g., Cmd+W right before Cmd+Shift+T) so the list already
      // holds the item just closed.
      await mutations.waitFor(isCloseCommand);
      const items = await api.closedItems();
      const latest = items[0];
      if (!latest) return;
      await restoreClosedItem(latest.id);
    } catch (reason) {
      setMutationError(messageOf(reason));
    } finally {
      reopeningClosedItem = false;
    }
  }

  function runShortcut(action: AppShortcutAction) {
    const current = untrack(projection);
    const currentPage = untrack(page);
    const currentTab = untrack(tab);
    const currentWorkspace = untrack(workspace);
    const focused = untrack(focusedPaneId);
    const selection = untrack(selectedPanes);
    if (action === "settings") {
      openSettings();
      return;
    }
    if (action === "newWorkspace") {
      exitSettings();
      createWorkspace();
      return;
    }
    if (action === "reopenClosed") {
      void reopenLastClosedItem();
      return;
    }
    if (action === "handleAndNext" || action === "nextAttention") {
      if (!current) return;
      const from = currentPage === "workspace" ? focused : null;
      if (action === "handleAndNext" && from) {
        const status = current.agentStatuses[from];
        if (canSetOutcomeHandled(status) && !status?.handled && !waitsOnBackground(status))
          setHandled(from, true);
      }
      const next =
        action === "nextAttention"
          ? untrack(nextSidebarAttentionPane)
          : nextAttentionPane(navigationPaneOrder(current), current.agentStatuses, from);
      if (next && next !== from) {
        exitSettings();
        requestFocus({ paneId: next });
        return true;
      }
      return;
    }
    if (currentPage !== "workspace") return;
    if (action === "newTab") {
      createTab();
      return;
    }
    if (action === "previousTab" || action === "nextTab") {
      // Tabs wrap around like a browser's or Terminal's.
      const ids = currentWorkspace?.tabIds ?? [];
      if (!currentTab || ids.length < 2) return;
      const step = action === "nextTab" ? 1 : -1;
      const nextTabId = ids[(ids.indexOf(currentTab.id) + step + ids.length) % ids.length];
      if (nextTabId)
        requestFocus({ tabId: nextTabId, paneId: selection[nextTabId]?.paneId ?? undefined });
      return;
    }
    if (!currentTab || !focused || !currentTab.panes[focused]) return;
    if (action === "closePane") {
      closePane(currentTab, focused);
      return;
    }
    createPane(currentTab, focused, action === "splitHorizontal" ? "horizontal" : "vertical");
  }

  async function logout() {
    // Changes still in the outbox go out while the session lasts; logout clears what remains.
    await mutations.flush(LOGOUT_OUTBOX_WAIT_MS);
    const deviceId = untrack(auth).device?.id;
    if (
      deviceId &&
      (await signOutDevice(
        deviceId,
        async () => {
          await revokeNativeNotifications().catch(() => undefined);
        },
        onAuthChanged,
      ))
    )
      reloadPage();
  }

  documentTitle(() => {
    if (settingsRoute()) return text("shell.settings.title");
    const currentTab = tab();
    const currentWorkspace = workspace();
    return [
      currentTab ? tabTitle(currentTab, titleFor, hostAgents().labels) : "",
      currentWorkspace
        ? titleFor(currentWorkspace.id, workspaceFallbackTitle(currentWorkspace.name))
        : "",
    ]
      .filter(Boolean)
      .join(" — ");
  });

  const loaded = computed(() => projection() !== null);
  /** The Tabs whose surfaces stay mounted: the active one, the recent one and busy ones. */
  const shownTabIds = computed(() => {
    const current = projection();
    if (!current) return [];
    const activeId = tab()?.id;
    const retained = retainedTabIds();
    const busy = busyTabIds();
    return Object.values(current.tabs)
      .filter((item) => {
        const owner = current.workspaces[item.workspaceId];
        if (!owner?.tabIds.includes(item.id)) return false;
        return item.id === activeId || retained.includes(item.id) || busy.has(item.id);
      })
      .map((item) => item.id);
  });

  const toastPlacement = (): ToastPlacement => (compact() ? "top" : "desktop");

  function CloseSaveNotice() {
    return () => {
      const error = closeSaveError();
      if (!error) return null;
      return (
        <AppToastCard
          placement={toastPlacement}
          role="alert"
          data-slot="close-save-error"
          class="min-w-0 p-3 text-meta"
        >
          <div class="flex items-start gap-2">
            <CircleAlert class="size-4 shrink-0 text-destructive" />
            <div class="min-w-0 flex-1">
              <p>{text("shell.saveError.title")}</p>
              <ul class="mt-1 max-h-24 list-none overflow-y-auto p-0 text-muted-foreground [overflow-wrap:anywhere]">
                {error.files.map(({ path }) => (
                  <li>{path}</li>
                ))}
              </ul>
            </div>
            <IconButton
              label={text("shell.saveError.dismiss")}
              onClick={() => closeSaveError.set(null)}
            >
              <X />
            </IconButton>
          </div>
          <Button variant="outline" class="mt-2" onClick={error.run}>
            {text("shell.saveError.discardAndClose")}
          </Button>
        </AppToastCard>
      );
    };
  }

  // The desktop shell keeps out of the safe areas an edge-to-edge window reports, such as an
  // Android tablet's system bars; the compact header and Pane sheet inset themselves.
  const content = () => {
    const current = projection as Accessor<NonNullable<ReturnType<typeof projection>>>;
    const hostJobs = useHostJobs();
    return (
      <main
        class="app-shell group/shell relative grid h-dvh grid-cols-[var(--sidebar-width)_minmax(0,1fr)_var(--conversation-width)] pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] transition-[grid-template-columns] duration-layout ease-emphasized data-[compact=true]:block data-[compact=true]:p-0 data-[sidebar-resizing=true]:cursor-col-resize data-[sidebar-resizing=true]:select-none data-[sidebar-resizing=true]:transition-none data-[conversation-resizing=true]:cursor-col-resize data-[conversation-resizing=true]:select-none data-[conversation-resizing=true]:transition-none"
        data-compact={() => String(compact())}
        data-sidebar-resizing={() => String(sidebarResizing())}
        data-conversation-resizing={() => String(conversationWidth.resizing())}
        data-conversation-docked={() => String(conversationOpen() && !compact())}
        data-sidebar-collapsed={() => String(railHidden())}
        style={() => ({
          "--sidebar-width": `${sidebarCollapsed() ? 0 : sidebarWidth()}px`,
          "--sidebar-docked-width": `${sidebarWidth()}px`,
          "--conversation-width": `${conversationOpen() && !compact() ? conversationWidth.width() : 0}px`,
        })}
      >
        <AppShortcuts onAction={runShortcut} />
        {/* Compact screens list closed items in a dialog; the desktop rail anchors them under its
            header button. */}
        <ClosedItemsDialog
          open={() => closedItemsOpen() && compact()}
          onOpenChange={(open) => closedItemsOpen.set(open)}
          onRestore={restoreClosedItem}
        />
        <HostJobsDialog
          open={hostJobsOpen}
          onOpenChange={(open) => {
            hostJobsOpen.set(open);
            if (!open) hostJobsInitialJobId.set(null);
          }}
          daemon={() => (hostKeysReady() ? daemon() : null)}
          summary={hostJobsSummary}
          projection={current}
          initialJobId={hostJobsInitialJobId}
          onJobsLoaded={hostJobs.replaceJobs}
          onJobUpdated={hostJobs.patchJob}
          onJobDeleted={hostJobs.removeJob}
          query={props.hostJobsQuery}
          onNavigatePane={(workspaceId, target) => requestFocus({ workspaceId, ...target })}
        />
        <ConfirmClose pending={confirmClose.pending} answer={confirmClose.answer} />
        <ConfirmUnsavedClose
          pending={confirmUnsavedClose.pending}
          answer={confirmUnsavedClose.answer}
        />
        <PaneShareHost canShare={() => auth().device?.kind !== "temporary"} />
        <AppToastViewport
          placement={toastPlacement}
          rightOffset={() => (conversationOpen() && !compact() ? conversationWidth.width() : 0)}
        >
          {() => {
            const message = mutationError() ?? enrollmentNotice();
            return message ? (
              <AppToastCard
                placement={toastPlacement}
                data-slot="mutation-error"
                class="flex items-center gap-3 p-3 text-control"
                role="alert"
              >
                <CircleAlert class="shrink-0 text-destructive" />
                <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">{message}</span>
                <IconButton
                  label={text("shell.saveError.dismiss")}
                  class="shrink-0"
                  onClick={() => {
                    if (mutationError()) setMutationError(null);
                    else enrollmentNotice.set(null);
                  }}
                >
                  <X />
                </IconButton>
              </AppToastCard>
            ) : null;
          }}
          <CloseSaveNotice />
          <AppToast
            toast={appNotice.current}
            dismiss={appNotice.dismiss}
            setPaused={appNotice.setPaused}
            placement={toastPlacement}
          />
        </AppToastViewport>
        <WorkspaceSidebar
          settingsOpen={() => page() === "settings"}
          compact={compact}
          hidden={railHidden}
          history={workspaceHistory}
          titleForLocation={historyLocationTitle}
          projection={current}
          workspaceIds={sidebarWorkspaceIds}
          attention={{
            unreadQueue: sidebarUnreadQueue,
            progressPanes: sidebarInProgressPanes,
            hasNext: canAdvanceSidebarAttention,
            onNext: nextSidebarAttention,
          }}
          activeWorkspaceId={activeWorkspaceId}
          activeTabId={() => tab()?.id ?? null}
          focusedPaneId={focusedPaneId}
          terminalCommands={terminalCommands}
          update={update}
          daemonSelection={daemonSelection}
          closedItems={{
            open: () => closedItemsOpen() && !compact() && !sidebarCollapsed(),
            onOpenChange: (open) => closedItemsOpen.set(open),
            onRestore: restoreClosedItem,
          }}
          onCreate={createWorkspace}
          onSelect={selectWorkspace}
          onSelectTarget={(workspaceId, target) => requestFocus({ workspaceId, ...target })}
          onReorder={reorderWorkspace}
          onClose={closeWorkspace}
          onCloseTab={closeTab}
          onClosePane={closePane}
          onHide={() => setSidebarCollapsed(true)}
          hostJobsSummary={hostJobsSummary}
          onOpenJobs={() => openHostJobs(null)}
          onSettings={openSettings}
        />
        <hr
          class="sidebar-resize-handle absolute top-0 bottom-0 left-[calc(env(safe-area-inset-left)+var(--sidebar-width)-var(--spacing-2))] z-10 m-0 grid h-full w-2 touch-none cursor-col-resize place-items-center border-0 bg-transparent p-0 outline-none transition-[left] duration-layout ease-emphasized group-data-[compact=true]/shell:hidden group-data-[sidebar-collapsed=true]/shell:hidden group-data-[sidebar-resizing=true]/shell:transition-none after:h-[clamp(88px,16vh,144px)] after:w-0.5 after:scale-y-75 after:rounded-full after:bg-[linear-gradient(to_bottom,transparent,color-mix(in_oklch,var(--focus)_24%,transparent)_24%,color-mix(in_oklch,var(--focus)_68%,transparent)_50%,color-mix(in_oklch,var(--focus)_24%,transparent)_76%,transparent)] after:opacity-0 after:transition-[opacity,transform] after:duration-layout after:ease-emphasized after:content-[''] hover:after:scale-y-100 hover:after:opacity-100 focus-visible:after:scale-y-100 focus-visible:after:opacity-100 group-data-[sidebar-resizing=true]/shell:after:scale-y-100 group-data-[sidebar-resizing=true]/shell:after:opacity-100"
          aria-label={text("shell.sidebar.resize")}
          aria-hidden={() => String(page() === "settings")}
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={sidebarWidth}
          aria-valuetext={() => `${sidebarWidth()}px`}
          tabIndex={() => (compact() || sidebarCollapsed() || page() === "settings" ? -1 : 0)}
          onDoubleClick={resetSidebarWidth}
          onKeyDown={resizeSidebarWithKeyboard}
          onPointerDown={startSidebarResize}
        />

        <Drawer
          open={mobileNavOpen}
          onOpenChange={setMobileNavOpen}
          swipeDirection="left"
          swipeBackdrop
          pullRef={(pull) => {
            workspaceDrawerPull = pull;
          }}
        >
          <MobileSwipeArea
            disabled={() => !compact() || page() !== "workspace" || mobileNavigation() === "panes"}
            leading={() => workspaceDrawerPull}
            trailing={() => (daemon() ? conversationDrawerPull : null)}
            class={() =>
              cn(
                "workspace-page relative flex min-h-0 min-w-0 flex-col bg-background",
                compact() && "h-dvh",
                page() === "settings" && "invisible pointer-events-none",
              )
            }
            aria-hidden={() => String(page() === "settings")}
            inert={() => page() === "settings"}
          >
            <MobileShellHeader
              daemonSelection={daemonSelection}
              compact={compact}
              history={workspaceHistory}
              titleForLocation={historyLocationTitle}
              versions={versions}
              update={update}
              projection={current}
              workspaceIds={sidebarWorkspaceIds}
              attention={{
                unreadQueue: sidebarUnreadQueue,
                progressPanes: sidebarInProgressPanes,
                hasNext: canAdvanceSidebarAttention,
                onNext: () => {
                  if (nextSidebarAttention()) setMobileNavOpen(false);
                },
              }}
              workspace={workspace}
              tab={tab}
              activeWorkspaceId={activeWorkspaceId}
              focusedPaneId={focusedPaneId}
              paneCwd={paneCwd}
              terminalCommands={terminalCommands}
              paneNavigationOpen={() => mobileNavigation() === "panes"}
              onPaneNavigationOpenChange={(open) => mobileNavigation.set(open ? "panes" : null)}
              onDrawerOpenChange={setMobileNavOpen}
              onSelectWorkspace={selectWorkspace}
              onSelectTarget={(workspaceId, target) => requestFocus({ workspaceId, ...target })}
              onCreateWorkspace={createWorkspace}
              onClosedItems={() => closedItemsOpen.set(true)}
              hostJobsSummary={hostJobsSummary}
              onOpenJobs={() => openHostJobs(null)}
              onOpenConversation={() => conversationOpen.set(true)}
              onSettings={openSettings}
              onReorderWorkspace={reorderWorkspace}
              onCloseWorkspace={closeWorkspace}
              onCloseTab={closeTab}
              onClosePane={closePane}
              onSelectPane={(tabId, paneId) =>
                batch(() => {
                  activeTabId.set(tabId);
                  setFocusedPaneId(paneId);
                  pendingFocusTarget.set(null);
                  focusRequestPaneId.set(null);
                })
              }
            />
            <Show when={() => installs.pending().length > 0}>
              <InstallBanner
                installs={installs.pending}
                deviceId={() => auth().device?.id}
                onChanged={installs.refreshPending}
              />
            </Show>
            <Show when={() => !tab()}>
              <DesktopWorkspaceHeader
                compact={compact}
                onRevealSidebar={revealSidebar}
                onRevealConversation={revealConversation}
              />
            </Show>
            <Show when={() => hostKeyStatus() === "rotating"}>
              <p role="status" class="border-b px-4 py-2 text-caption text-muted-foreground">
                {text("shell.hostKey.rotating")}
              </p>
            </Show>
            <Show
              when={hostKeepsPanes}
              fallback={
                <div class="grid min-h-0 flex-1 place-items-center px-6 text-center" role="status">
                  <div>
                    <h2 class="text-title font-semibold">
                      {() => {
                        switch (hostKeyStatus()) {
                          case "pending":
                            return ENROLLMENT_LABELS.pendingHost;
                          case "identityChanged":
                            return text("shell.hostKey.identityChanged");
                          case "keysMissing":
                            return text("shell.hostKey.keysMissing");
                          case "missing":
                            return keyMissingMessage;
                          case "checkFailed":
                            return text("shell.hostKey.checkFailed");
                          default:
                            return text("shell.hostKey.checking");
                        }
                      }}
                    </h2>
                    <p class="mt-2 text-description text-muted-foreground">
                      {() => {
                        if (hostKeyStatus() === "identityChanged")
                          return text("keys.identityChangedHelp");
                        if (hostKeyStatus() === "missing") return keyMissingHelp;
                        return "";
                      }}
                    </p>
                    <Show when={() => (auth().device?.kind === "device" ? activeDaemonId() : null)}>
                      {(id) => <HostKeyReset daemonId={id()} />}
                    </Show>
                  </div>
                </div>
              }
            >
              <Show
                when={() => Boolean(workspace() && tab())}
                fallback={
                  <Show
                    when={() => workspace()?.id}
                    fallback={<NoWorkspaces daemon={daemon} onCreate={createWorkspace} />}
                  >
                    {(workspaceId) => (
                      <EmptyWorkspace workspaceId={workspaceId} onCreateTab={() => createTab()} />
                    )}
                  </Show>
                }
              >
                <WorkspaceTabStrip
                  compact={compact}
                  workspace={() => workspace() as NonNullable<ReturnType<typeof workspace>>}
                  tab={() => tab() as Tab}
                  tabIds={tabIds}
                  projection={current}
                  paneDrag={paneDrag}
                  onSelect={(tabId) =>
                    batch(() => {
                      activeTabId.set(tabId);
                      pendingFocusTarget.set(null);
                    })
                  }
                  onReorder={reorderTab}
                  onMoveToWorkspace={(tabId, target) => {
                    const current = untrack(workspace);
                    if (current) return moveTabToWorkspace(current, tabId, target);
                  }}
                  onCreate={createTab}
                  nativeBrowser={nativeBrowser}
                  onClose={closeTab}
                  onRevealSidebar={revealSidebar}
                  onRevealConversation={revealConversation}
                />
              </Show>
              <div
                class={() =>
                  cn(
                    "pane-stage relative flex min-h-0 flex-1 flex-col",
                    // Desktop Panes float on the window tone one gap from its edges; a compact Pane
                    // is one sheet under the header that runs through the bottom safe area
                    // (DESIGN.md). While an on-screen keyboard is open the Tab strip folds away, so
                    // the gap runs along the top too.
                    compact()
                      ? "overflow-hidden bg-surface p-0 pb-[env(safe-area-inset-bottom)]"
                      : "bg-transparent pr-2 pb-2 transition-[padding-top,padding-left] duration-layout ease-emphasized in-data-[keyboard=open]:pt-2",
                    // Without the rail the window tone's gap runs along the left edge as well.
                    railHidden() && "pl-2",
                  )
                }
                hidden={() => !workspace() || !tab()}
              >
                {/* Retained Tabs fill this frame, so the stage padding stays around them. */}
                <div class="pane-stage-frame relative flex min-h-0 flex-1 flex-col">
                  {connect || previewPanes ? (
                    <For each={shownTabIds} keyBy={(id) => id}>
                      {(id) => <ShellTab tabId={untrack(id)} />}
                    </For>
                  ) : (
                    () => {
                      const currentTab = tab();
                      return currentTab ? (
                        <div
                          id={`tab-panel-${currentTab.id}`}
                          role="tabpanel"
                          aria-labelledby={`tab-${currentTab.id}`}
                          class="grid min-h-0 flex-1 place-items-center text-caption text-muted-foreground"
                        >
                          Navigation fixture
                        </div>
                      ) : null;
                    }
                  )}
                </div>
              </div>
            </Show>
          </MobileSwipeArea>
        </Drawer>
        {/* The conversation's handle straddles the gap between the work area and the panel, and
            resizes it like the rail's handle. */}
        <hr
          class="conversation-resize-handle absolute top-0 bottom-0 right-[calc(env(safe-area-inset-right)+var(--conversation-width))] z-10 m-0 grid h-full w-2 touch-none cursor-col-resize place-items-center border-0 bg-transparent p-0 outline-none transition-[right] duration-layout ease-emphasized group-data-[compact=true]/shell:hidden group-data-[conversation-resizing=true]/shell:transition-none after:h-[clamp(88px,16vh,144px)] after:w-0.5 after:scale-y-75 after:rounded-full after:bg-[linear-gradient(to_bottom,transparent,color-mix(in_oklch,var(--focus)_24%,transparent)_24%,color-mix(in_oklch,var(--focus)_68%,transparent)_50%,color-mix(in_oklch,var(--focus)_24%,transparent)_76%,transparent)] after:opacity-0 after:transition-[opacity,transform] after:duration-layout after:ease-emphasized after:content-[''] hover:after:scale-y-100 hover:after:opacity-100 focus-visible:after:scale-y-100 focus-visible:after:opacity-100 group-data-[conversation-resizing=true]/shell:after:scale-y-100 group-data-[conversation-resizing=true]/shell:after:opacity-100"
          hidden={() => !conversationOpen() || compact()}
          aria-label={text("shell.assistant.resize", { name: ASSISTANT_NAME })}
          aria-orientation="vertical"
          aria-valuemin={CONVERSATION_MIN_WIDTH}
          aria-valuemax={CONVERSATION_MAX_WIDTH}
          aria-valuenow={conversationWidth.width}
          aria-valuetext={() => `${conversationWidth.width()}px`}
          tabIndex={0}
          onDoubleClick={conversationWidth.reset}
          onKeyDown={conversationWidth.keyboard}
          onPointerDown={conversationWidth.start}
        />
        {/* The docked Assistant is the grid's third column, on the window tone like the rail; it folds
            and unfolds over the layout step as the rail does. Its title takes the Tab header's
            line, where the Windows caption buttons sit while it is open, and the panel keeps its
            width while the column moves. */}
        <aside
          class="conversation-dock min-h-0 min-w-0 overflow-hidden group-data-[compact=true]/shell:hidden"
          aria-hidden={() => String(!conversationOpen() || compact())}
          inert={() => !conversationOpen() || compact()}
        >
          <div class="h-full" style={() => ({ width: `${conversationWidth.width()}px` })}>
            <ConversationPanel
              layout="dock"
              daemon={() => (hostKeysReady() ? daemon() : null)}
              open={() => conversationOpen() && !compact()}
              onClose={() => conversationOpen.set(false)}
              onShowPane={showConversationPane}
              onOpenHostSettings={openConversationHostSettings}
              screen={conversationScreen}
              knownPane={knownPane}
            />
          </div>
        </aside>
        <Drawer
          open={() => conversationOpen() && compact()}
          onOpenChange={(open) => conversationOpen.set(open)}
          swipeDirection="right"
          swipeBackdrop
          pullRef={(pull) => {
            conversationDrawerPull = pull;
          }}
        >
          <DrawerContent
            side="right"
            class="touch-pan-y gap-0 overflow-hidden bg-background p-0 data-[side=right]:w-[min(82vw,420px)]"
            showCloseButton={false}
            aria-label={ASSISTANT_NAME}
          >
            <ConversationPanel
              layout="sheet"
              daemon={() => (hostKeysReady() ? daemon() : null)}
              open={() => conversationOpen() && compact()}
              onClose={() => conversationOpen.set(false)}
              onShowPane={showConversationPane}
              onOpenHostSettings={openConversationHostSettings}
              screen={conversationScreen}
              knownPane={knownPane}
            />
          </DrawerContent>
        </Drawer>
        {() => (settingsOpen() ? untrack(() => <Settings />) : null)}
      </main>
    );
  };

  /** One Tab's Panes, kept mounted while its Tab is retained. */
  function ShellTab(tabProps: { tabId: string }): Child {
    const id = tabProps.tabId;
    const retained = computed(() => projection()?.tabs[id]);
    const owner = computed(() => {
      const item = retained();
      return item ? projection()?.workspaces[item.workspaceId] : undefined;
    });
    // Its Panes keep their Host's runtimes for as long as the Host stays the same, whatever else
    // in the Workspace changes.
    const daemonId = computed(() => owner()?.daemonId ?? "");
    const host = computed(() => {
      const current = owner();
      return current ? projection()?.daemons[current.daemonId] : undefined;
    });
    const active = computed(() => tab()?.id === id);
    return (
      <Show when={() => Boolean(retained() && owner())}>
        <RetainedTab
          active={active}
          id={`tab-panel-${id}`}
          labelledBy={() => (compact() ? undefined : `tab-${id}`)}
        >
          <TabRetentionProvider tabId={id} onPaneBusyChange={reportPaneBusy}>
            <SurfaceActivity.Provider value={() => active() && page() === "workspace"}>
              <PaneLayout
                layout={() => (retained() as Tab).layout}
                tab={() => retained() as Tab}
                daemonStatus={() => host()?.status ?? "offline"}
                daemonSleeping={() => host()?.sleeping}
                daemonId={daemonId}
                daemonName={() => host()?.name}
                nativeBrowser={nativeBrowser}
                embeddedPreview={embeddedPreview}
                relayCarrier={relayCarrier}
                agentStatuses={() => projection()?.agentStatuses ?? {}}
                versions={versions}
                compact={compact}
                focusedPaneId={() => selectedPanes()[id]?.paneId ?? null}
                onFocus={setFocusedPaneId}
                focusRequestPaneId={() => (active() ? focusRequestPaneId() : null)}
                onFocusRequestHandled={handleFocusRequestHandled}
                onMutate={mutate}
                onCreatePane={createPane}
                onClosePane={closePane}
                registerPaneDetails={registerPaneDetails}
                canMoveAcrossTabs={() => (owner()?.tabIds.length ?? 0) > 1}
                externalDropIntent={() => paneDrag()?.target ?? null}
                onPaneDragStart={startPaneDrag}
                onPaneDragMove={updatePaneDrag}
                onPaneDragFinish={finishPaneDrag}
                onPaneDragCancel={cancelPaneDrag}
              />
            </SurfaceActivity.Provider>
          </TabRetentionProvider>
        </RetainedTab>
      </Show>
    );
  }

  /** The Settings page. */
  function Settings(): Child {
    const current = projection as Accessor<NonNullable<ReturnType<typeof projection>>>;
    return (
      <SettingsPage
        route={() => settingsRoute() ?? { section: "index" }}
        settings={settings}
        hosts={() => Object.values(current().daemons)}
        versions={versions}
        device={() => auth().device}
        hostAgents={hostAgents}
        onDeviceChanged={async () => onAuthChanged(await api.authStatus())}
        onLogout={logout}
        browserPanes={nativeBrowser}
        onSave={saveDeviceSettings}
        onUpdateHost={async (host, name) => {
          await api.updateHostProfile(host.id, name, host.revision);
          await reload();
        }}
        onLeaveHost={async (host) => {
          await api.leaveDaemon(host.id);
          await reload();
          upSettings("/settings");
        }}
        onNavigate={navigateSettings}
        onExit={exitSettings}
        onBack={backSettings}
        canForward={canForwardSettings}
        onForward={forwardSettings}
        onUp={upSettings}
        describePane={(paneId) =>
          paneLocation(current(), paneId, titleFor, untrack(hostAgents).labels)
        }
      />
    );
  }

  return (
    <MutationActivityContext.Provider value={mutationActivity}>
      <HostAgentsContext.Provider value={hostAgents}>
        <AgentOutcomeContext.Provider value={setHandled}>
          <PaneNotificationsContext.Provider value={setNotifications}>
            <HostJobsProvider
              daemons={() => projection()?.daemons ?? {}}
              summaries={() => projection()?.hostJobs ?? {}}
              enabled={() => connect && hostKeysReady()}
              initialJobs={props.initialHostJobs}
              query={props.hostJobsQuery}
              onOpenJobs={openHostJobs}
            >
              <ItemCommandsContext.Provider value={menuContext}>
                <PaneCommandQueue.Provider value={paneCommandQueue}>
                  <ConfirmDialogHost />
                  {() =>
                    loaded()
                      ? untrack(content)
                      : error()
                        ? untrack(() => (
                            // The control connection retries the first read on its own
                            // reconnects; the button reads at once.
                            <FatalError
                              message={() => error() ?? ""}
                              retry={async () => {
                                await reload();
                              }}
                              retriedElsewhere
                            />
                          ))
                        : untrack(() => <LoadingScreen />)
                  }
                </PaneCommandQueue.Provider>
              </ItemCommandsContext.Provider>
            </HostJobsProvider>
          </PaneNotificationsContext.Provider>
        </AgentOutcomeContext.Provider>
      </HostAgentsContext.Provider>
    </MutationActivityContext.Provider>
  );
}
