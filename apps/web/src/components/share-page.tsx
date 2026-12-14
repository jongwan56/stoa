import {
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import type { WorkScreenTarget } from "@/agent";
import { locale, text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { buttonVariants } from "@/ui/button-variants";
import { Link2Off, LoaderCircle, WifiOff } from "@/ui/icons";
import { Input } from "@/ui/input";
import { AgentRelayPool, watchAgentRelayResume } from "../agent-relay";
import { ApiError, api, type ShareView } from "../api";
import mark from "../assets/brand/mark.svg";
import { SIDEBAR_COLLAPSED_KEY, SIDEBAR_WIDTH_KEY } from "../browser-storage";
import {
  incompleteShareMessage,
  loadGuestKey,
  readGuestSecret,
  saveGuestSecret,
  takeShareSecret,
} from "../e2e/share-keys";
import { cn } from "../lib/utils";
import { receiveShareHandoff, shareHandoff } from "../share-handoff";
import type { SharedPaneRoute, ShareRoute } from "../share-route";
import { reloadRequired } from "../protocol-guard";
import { reloadNeeded, webAutoUpdate } from "../web-update";
import { attemptWaitMessage } from "../workspace-shell/app-screens";
import { messageOf } from "../workspace-shell/error-message";
import type { AgentSurfaceGuest } from "./agent-surface";
import { SPINNER_DELAY_MS } from "./delayed-spinner";
import { FormField } from "./form-field";
import { shareModeLabel } from "./pane-shares";
import { reloadUpdate, StoaUpdateButton } from "./stoa-update";

const guestPools = new Map<string, AgentRelayPool>();
/** The guest's own Agent socket for one share, shared by the page's Panes. */
function guestPool(shareId: string) {
  let pool = guestPools.get(shareId);
  if (!pool) {
    pool = new AgentRelayPool(undefined, "shared", `/ws/shares/${shareId}/agents`);
    guestPools.set(shareId, pool);
  }
  return pool;
}

export type ConnectSocket = (
  paneId: string,
  attachmentId: string,
) => ReturnType<AgentRelayPool["open"]>;

/** Keeps the share's guest socket warm while the current scope lives. */
function guestSocket(
  shareId: string,
  load: () => Promise<{ keyRef: { kind: "share"; keyShareId: string }; root: CryptoKey }>,
): ConnectSocket {
  const pool = guestPool(shareId);
  const stopRecovery = watchAgentRelayResume(pool);
  const release = pool.warm();
  onCleanup(() => {
    stopRecovery();
    release();
  });
  return (paneId, attachmentId) => pool.open(paneId, attachmentId, load);
}

/** Opens a page of this share in a new tab, as a member's Pane would open a Pane beside it. */
function openTab(path: string) {
  window.open(path, "_blank", "noopener");
}

/** A guest sees the theme its system asks for; the device's own appearance is a member's. */
function SystemTheme(): Child {
  const root = document.documentElement;
  delete root.dataset.boot;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => root.classList.toggle("dark", media.matches);
  apply();
  media.addEventListener("change", apply);
  onCleanup(() => media.removeEventListener("change", apply));
  return null;
}

/**
 * Where the shared conversation's Agent parts go and what they show. The page lays out `element`
 * and `share-app.tsx` draws the Agent Pane in it, so the page itself does not load the Pane.
 */
export type ShareSurface =
  | {
      kind: "conversation";
      element: HTMLElement;
      paneId: string;
      provider: string;
      subagentId?: string;
      readOnly: boolean;
      guest: AgentSurfaceGuest;
      onTitle: (title: string | null) => void;
      connectSocket: ConnectSocket;
      onOpenWorkScreen: (target: WorkScreenTarget, cwd: string) => Promise<void>;
      onConnectionChange: (ready: boolean) => void;
    }
  | {
      kind: "work";
      element: HTMLElement;
      paneId: string;
      provider: string;
      cwd: string;
      target: WorkScreenTarget;
      connectSocket: ConnectSocket;
      onOpen: (target: WorkScreenTarget, cwd: string) => Promise<void>;
    };

/** A share link's pages: opening the link, then the shared conversation and the pages it opens. */
export function ShareApp(props: {
  initialRoute: ShareRoute;
  /** Receives where the Agent parts go, and `null` once they are gone. */
  surface: (surface: ShareSurface | null) => void;
  openShare?: typeof api.openShare;
  shareView?: typeof api.shareView;
  connectSocket?: ConnectSocket;
  replaceAddress?: (path: string) => void;
}): Child {
  const replaceAddress =
    props.replaceAddress ?? ((path: string) => window.history.replaceState(null, "", path));
  const route = signal(props.initialRoute);
  const inviteSecret = props.initialRoute.kind === "link" ? takeShareSecret() : undefined;
  webAutoUpdate(reloadRequired);
  // The page draws first and takes the system theme after, as the first frame was painted.
  return [
    () => {
      const current = route();
      if (current.kind === "link")
        return !inviteSecret ? (
          <EntryCard title={text("shares.entry.unavailableTitle")}>
            <p class="text-muted-foreground">{incompleteShareMessage}</p>
          </EntryCard>
        ) : (
          <ShareEntry
            token={current.token}
            openShare={props.openShare}
            onOpened={(shareId) => {
              saveGuestSecret(shareId, inviteSecret);
              // The link has done its work; the address bar keeps only the guest's page.
              replaceAddress(`/shares/${shareId}`);
              route.set({ kind: "conversation", shareId });
            }}
          />
        );
      const pane = (route: SharedPaneRoute) => (
        <SharedPane
          route={route}
          surface={props.surface}
          loadView={props.shareView}
          connectSocket={props.connectSocket}
        />
      );
      return current.kind === "handoff" ? <Handoff route={current} pane={pane} /> : pane(current);
    },
    <Show when={reloadNeeded}>
      <div class="fixed right-2 top-2 z-50 rounded-control bg-popover shadow-layer-overlay">
        <StoaUpdateButton update={reloadUpdate} />
      </div>
    </Show>,
    <SystemTheme />,
  ];
}

function Handoff(props: {
  route: Extract<ShareRoute, { kind: "handoff" }>;
  pane: (route: SharedPaneRoute) => Child;
}): Child {
  const { shareId, handoffId } = props.route;
  const abort = new AbortController();
  const route = signal<SharedPaneRoute | "unavailable" | "pending">("pending");
  onCleanup(() => abort.abort());
  void receiveShareHandoff(shareId, handoffId, abort.signal).then((handoff) => {
    if (abort.signal.aborted) return;
    route.set(
      !handoff
        ? "unavailable"
        : handoff.kind === "fork"
          ? { kind: "conversation", shareId: handoff.shareId }
          : { ...handoff, shareId },
    );
  });
  return () => {
    const current = route();
    if (current === "pending") return <LoadingScreen label={text("shares.handoff.opening")} />;
    if (current === "unavailable") {
      const hasSecret = Boolean(readGuestSecret(shareId));
      return (
        <EntryCard title={text("shares.handoff.reopenTitle")}>
          <p class="text-muted-foreground">
            {hasSecret
              ? text("shares.handoff.reopenFromConversation")
              : text("shares.handoff.reopenFromLink")}
          </p>
          {hasSecret ? (
            <a
              data-slot="button"
              data-variant="outline"
              data-size="default"
              class={`mt-6 ${buttonVariants({ variant: "outline", touch: "grow" })}`}
              href={`/shares/${shareId}`}
            >
              {text("shares.handoff.openConversation")}
            </a>
          ) : null}
        </EntryCard>
      );
    }
    return props.pane(current);
  };
}

function EntryCard(props: { title: string; children: Child }): Child {
  return (
    <main class="entry-backdrop grid h-dvh min-h-dvh place-items-center overflow-y-auto p-6 max-[480px]:p-4">
      <section
        class="w-full max-w-entry rounded-2xl bg-surface p-8 shadow-layer-overlay max-[480px]:p-6"
        aria-labelledby="share-entry-title"
      >
        <div class="mb-8 grid size-10 place-items-center" aria-hidden="true">
          <BrandMark size={40} />
        </div>
        <h1 id="share-entry-title" class="mt-6 mb-2 text-display font-semibold tracking-[-0.025em]">
          {props.title}
        </h1>
        {props.children}
      </section>
    </main>
  );
}

/** Decorative product identity. The surrounding heading or control supplies its accessible name. */
function BrandMark(props: { size: number }): Child {
  return (
    <img
      class="block shrink-0"
      src={mark}
      width={props.size}
      height={props.size}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}

function Unavailable(): Child {
  return (
    <EntryCard title={text("shares.entry.unavailableTitle")}>
      <p class="text-muted-foreground">{text("shares.entry.unavailable")}</p>
    </EntryCard>
  );
}

/** The page while the share opens: the plain sheet `index.html` paints, or the shell's frame for
 * a browser that last showed a member's workspace. A spinner appears only when it takes long. */
function LoadingScreen(props: { label: string }): Child {
  const width = storedSidebarWidth();
  const signedIn = document.documentElement.dataset.boot === "shell";
  const spinner = signal(false);
  const timer = window.setTimeout(() => spinner.set(true), SPINNER_DELAY_MS);
  onCleanup(() => window.clearTimeout(timer));
  return (
    <main
      class="fixed inset-0 grid bg-surface lg:grid-cols-[var(--loading-rail-width)_1fr] lg:bg-background lg:pt-[env(safe-area-inset-top)] lg:pr-[env(safe-area-inset-right)] lg:pb-[env(safe-area-inset-bottom)] lg:pl-[env(safe-area-inset-left)]"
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
          <span
            role="status"
            aria-live="polite"
            class={cn(
              "grid place-items-center",
              signedIn && "lg:rounded-xl lg:bg-surface lg:shadow-layer-pane",
            )}
          >
            <LoaderCircle
              class={() =>
                cn(
                  "size-5 animate-spin text-muted-foreground transition-opacity duration-fast ease-standard motion-reduce:animate-none",
                  spinner() ? "opacity-100" : "opacity-0",
                )
              }
            />
            <span class="sr-only">{props.label}</span>
          </span>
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

function ShareEntry(props: {
  token: string;
  onOpened: (shareId: string) => void;
  openShare?: typeof api.openShare;
}): Child {
  const openShare = props.openShare ?? api.openShare;
  const state = signal<"opening" | "name" | "unavailable">("opening");
  const name = signal("");
  const error = signal<string | null>(null);
  const submitting = signal(false);
  async function open(guestName?: string) {
    try {
      const result = await openShare(props.token, guestName);
      if (result.status === "opened") props.onOpened(result.shareId);
      else state.set("name");
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 404) state.set("unavailable");
      else {
        state.update((current) => (current === "opening" ? "name" : current));
        error.set(
          reason instanceof ApiError && reason.status === 429
            ? attemptWaitMessage(text("shares.entry.openLinkAction"), reason.retryAfterSeconds)
            : messageOf(reason),
        );
      }
    }
  }
  void open();
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    submitting.set(true);
    error.set(null);
    await open(untrack(name).trim());
    submitting.set(false);
  }
  return () => {
    switch (state()) {
      case "unavailable":
        return <Unavailable />;
      case "opening":
        return <LoadingScreen label={text("shares.entry.opening")} />;
      default:
        return (
          <EntryCard title={text("shares.page.sharedConversation")}>
            <p class="mb-6 text-muted-foreground">{text("shares.entry.nameIntro")}</p>
            <form class="mt-8 grid gap-6" onSubmit={(event) => void submit(event)}>
              <Show when={error}>
                <Alert>{error}</Alert>
              </Show>
              <FormField label={text("shares.entry.name")} htmlFor="share-guest-name">
                <Input
                  class="min-h-11"
                  id="share-guest-name"
                  name="guestName"
                  maxLength={64}
                  autocomplete="name"
                  value={name}
                  onInput={(event) => name.set(event.currentTarget.value)}
                  required
                />
              </FormField>
              <Button
                class="min-h-11"
                type="submit"
                disabled={() => submitting() || !name().trim()}
              >
                {() =>
                  submitting() ? text("shares.entry.submitting") : text("shares.entry.submit")
                }
              </Button>
            </form>
          </EntryCard>
        );
    }
  };
}

function expiry(value: string) {
  return new Date(value).toLocaleString(locale, {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** How often the page checks the share: the Host's connection, the title and whether it ends. */
const VIEW_REFRESH_MS = 30_000;

function shareView(shareId: string, loadView: typeof api.shareView = api.shareView) {
  const view = signal<ShareView | null>(null);
  const unavailable = signal(false);
  const error = signal<string | null>(null);
  async function refresh(abort?: AbortSignal) {
    try {
      const next = await loadView(shareId, abort);
      if (abort?.aborted) return;
      view.set(next);
      error.set(null);
    } catch (reason) {
      if (abort?.aborted) return;
      if (reason instanceof ApiError && reason.status === 404) unavailable.set(true);
      else error.set(messageOf(reason));
    }
  }
  const controller = new AbortController();
  void refresh(controller.signal);
  const timer = window.setInterval(() => void refresh(controller.signal), VIEW_REFRESH_MS);
  onCleanup(() => {
    controller.abort();
    window.clearInterval(timer);
  });
  return { view, unavailable, error, refresh };
}

function SharedPane(props: {
  route: SharedPaneRoute;
  surface: (surface: ShareSurface | null) => void;
  loadView?: typeof api.shareView;
  connectSocket?: ConnectSocket;
}): Child {
  const { route } = props;
  const shareId = route.shareId;
  const secret = readGuestSecret(shareId);
  if (!secret && !props.connectSocket) return <Unavailable />;
  const { view, unavailable, error, refresh } = shareView(shareId, props.loadView);
  const agentIdentity = signal<{ title?: string }>({});
  const shareKey = () => {
    const keyShareId = view.peek()?.keyShareId;
    if (!secret || !keyShareId) throw new Error(text("shares.page.keyMissing"));
    return { secret, keyShareId };
  };
  const connectSocket = props.connectSocket ?? guestSocket(shareId, () => loadGuestKey(shareKey()));
  let pendingFork: Window | null = null;
  const notice = signal<string | null>(null);
  const guest: AgentSurfaceGuest = {
    downloadUrl: (session) =>
      new URL(
        `/api/shares/${encodeURIComponent(shareId)}/downloads/${encodeURIComponent(session)}`,
        window.location.origin,
      ).href,
    openSubagent: async (subagentId) =>
      openTab(shareHandoff(shareId, { kind: "subagent", subagentId }, shareKey())),
    openParent: async () => openTab(`/shares/${shareId}`),
    forkAgent: async (fork) => {
      // Open the tab while the click still allows it; the fork's page fills it once ready.
      pendingFork = window.open("about:blank", "_blank");
      // Keep the handle for navigation, and sever the blank tab's access to this page.
      if (pendingFork) pendingFork.opener = null;
      try {
        await fork();
      } catch (reason) {
        pendingFork?.close();
        pendingFork = null;
        throw reason;
      }
    },
    opened: (paneId) => {
      const tab = pendingFork;
      pendingFork = null;
      void api
        .openShareFork(shareId, paneId)
        .then(({ shareId: fork, keyShareId }) => {
          const key = shareKey();
          if (key.keyShareId !== keyShareId) throw new Error(text("shares.page.keyMismatch"));
          const path = shareHandoff(fork, { kind: "fork", shareId: fork }, key);
          if (tab && !tab.closed) tab.location.href = path;
          else openTab(path);
        })
        .catch((reason: unknown) => {
          tab?.close();
          notice.set(text("shares.page.forkOpenFailed", { reason: messageOf(reason) }));
        });
    },
  };
  const openWorkScreen = async (target: WorkScreenTarget, cwd: string) => {
    if (untrack(view)?.mode !== "write") throw new Error(text("shares.page.readOnlyFiles"));
    if (target.kind === "draft") throw new Error(text("shares.page.noNewConversation"));
    openTab(shareHandoff(shareId, { kind: "work", cwd, target }, shareKey()));
  };
  // A closed socket may mean the link ended; look again at once rather than at the next check.
  const onConnectionChange = (ready: boolean) => {
    if (!ready) void refresh();
  };
  const loaded = computed(() => view() !== null);
  return () => {
    if (unavailable()) return <Unavailable />;
    if (!loaded()) {
      if (error())
        return (
          <EntryCard title={text("shares.page.sharedConversation")}>
            <Alert>{error}</Alert>
          </EntryCard>
        );
      return <LoadingScreen label={text("shares.entry.opening")} />;
    }
    return (
      <SharedConversation
        route={route}
        view={() => view() as ShareView}
        notice={notice}
        sharedTitle={() => agentIdentity().title}
        surface={(element) => {
          const write = () => (view() as ShareView).mode === "write";
          effect(() => {
            const current = view() as ShareView;
            if (route.kind === "work") {
              if (!write()) {
                props.surface(null);
                return;
              }
              props.surface({
                kind: "work",
                element,
                paneId: current.paneId,
                provider: "",
                cwd: route.cwd,
                target: route.target,
                connectSocket,
                onOpen: openWorkScreen,
              });
              return;
            }
            props.surface({
              kind: "conversation",
              element,
              paneId: current.paneId,
              provider: "",
              subagentId: route.kind === "subagent" ? route.subagentId : undefined,
              readOnly: !write(),
              guest,
              onTitle: (title) => agentIdentity.set({ title: title ?? undefined }),
              connectSocket,
              onOpenWorkScreen: openWorkScreen,
              onConnectionChange,
            });
          });
          onCleanup(() => props.surface(null));
        }}
      />
    );
  };
}

/** The shared conversation's page: its title bar, a notice and the conversation. */
function SharedConversation(props: {
  route: SharedPaneRoute;
  view: () => ShareView;
  notice: () => string | null;
  sharedTitle: () => string | undefined;
  surface: (element: HTMLElement) => void;
}): Child {
  const { route } = props;
  const write = () => props.view().mode === "write";
  const title = () =>
    route.kind === "subagent"
      ? text("shares.page.subagent")
      : route.kind === "work"
        ? route.target.kind === "file"
          ? route.target.path.split(/[\\/]/).pop()
          : text("shares.page.files")
        : (props.sharedTitle() ?? text("shares.page.sharedConversation"));
  documentTitle(() => title() ?? text("shares.page.sharedConversation"));
  return (
    <main class="fixed inset-0 flex flex-col bg-surface pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      <header class="flex min-h-11 shrink-0 items-center gap-3 border-b px-4">
        <BrandMark size={20} />
        <h1 class="min-w-0 flex-1 truncate text-control font-medium">{title}</h1>
        <Show when={() => !props.view().hostOnline}>
          <span class="flex flex-none items-center gap-1 text-meta text-muted-foreground">
            <WifiOff class="size-3.5" />
            {text("shares.page.hostOffline")}
          </span>
        </Show>
        <span class="flex-none rounded-full bg-interactive-selected px-2 text-caption font-medium">
          {() => shareModeLabel(props.view().mode)}
        </span>
        <span class="flex-none text-meta text-muted-foreground max-[480px]:hidden">
          {() => text("shares.page.expiresAt", { time: expiry(props.view().expiresAt) })}
        </span>
      </header>
      <Show when={props.notice}>
        <div class="flex shrink-0 items-center gap-2 px-4 py-2 text-meta text-destructive">
          <Link2Off class="size-4" />
          {props.notice}
        </div>
      </Show>
      <div class="@container flex min-h-0 flex-1 flex-col" ref={props.surface}>
        <Show when={() => route.kind === "work" && !write()}>
          <p role="status" class="m-auto p-4 text-muted-foreground">
            {text("shares.page.readOnlyFiles")}
          </p>
        </Show>
      </div>
    </main>
  );
}

/** Names the window after `title` while the current scope lives. */
function documentTitle(title: MaybeAccessor<string>) {
  effect(() => {
    document.title = `${read(title)} · Stoa`;
  });
}
