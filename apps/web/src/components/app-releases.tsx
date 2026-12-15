import {
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { buttonVariants } from "@/ui/button-variants";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";
import { LoaderCircle, RefreshCw } from "@/ui/icons";
import { hostAgents } from "../host-agents";
import {
  AppUpdateError,
  checkAppUpdate,
  inNativeShell,
  installAppUpdate,
  type NativePlatform,
  nativeEnvironment,
  openExternalUrl,
  startAndroidDownload,
} from "../native-bridge";
import {
  appRelease,
  type InstalledApp,
  installsItself,
  type ReleaseDownload,
  type Releases,
  releaseLabel,
} from "../releases";
import { recordTelemetry } from "../telemetry";
import { UPDATE_LABELS, type Versions, WEB_BUILD } from "../versions";
import {
  SettingsContentRow,
  SettingsDisclosure,
  SettingsGroup,
  SettingsRow,
} from "./settings-group";
import { buildLabel, WebUpdateDialog, webUpdateAvailable } from "./version-info";

type Report = (message: string | null) => void;

export function AppVersionSettings(props: {
  app: MaybeAccessor<InstalledApp | null>;
  releases: MaybeAccessor<Releases | null | undefined>;
  versions: MaybeAccessor<Versions | null>;
}): Child {
  const app = computed(() => read(props.app));
  const releases = () => read(props.releases);
  const versions = () => read(props.versions);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const downloads = () => releases()?.downloads.filter(({ product }) => product !== "daemon") ?? [];
  return (
    <SettingsGroup id="settings-versions" title={text("versions.app.title")}>
      {() => {
        const installed = app();
        return installed ? (
          <InstalledVersionRow app={installed} releases={releases} onError={error.set} />
        ) : (
          <WebVersionRow versions={versions} />
        );
      }}
      <SettingsRow label={text("versions.app.otherDevices")}>
        <Show
          when={() => downloads().length > 0}
          fallback={
            <span class="text-meta text-muted-foreground" role="status">
              {() =>
                releases() === undefined
                  ? text("versions.app.loading")
                  : releases() === null
                    ? text("versions.app.releasesFailed")
                    : text("versions.app.noDownloads")
              }
            </span>
          }
        >
          <div class="flex flex-wrap gap-x-2">
            <For each={downloads} keyBy={(download) => `${download.product}/${download.platform}`}>
              {(download) => (
                <a
                  href={() => download().url}
                  download={() => download().name}
                  rel="noopener"
                  data-slot="button"
                  data-variant="link"
                  data-size="sm"
                  class={buttonVariants({ variant: "link", size: "sm", touch: "reach" })}
                  onClick={(event) => {
                    if (!inNativeShell()) return;
                    event.preventDefault();
                    error.set(null);
                    notice.set(null);
                    void saveInApp(untrack(download)).then(notice.set, () =>
                      error.set(text("versions.app.downloadFailed")),
                    );
                  }}
                >
                  {() => releaseLabel(download())}
                </a>
              )}
            </For>
          </div>
        </Show>
      </SettingsRow>
      <Show when={() => downloads().some(({ product }) => product === "desktop")}>
        <SettingsContentRow>
          <p class="text-meta text-muted-foreground">{text("versions.app.desktopSigning")}</p>
        </SettingsContentRow>
      </Show>
      <Diagnostics app={app} versions={versions} />
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
        </SettingsContentRow>
      </Show>
      <Show when={notice}>
        <SettingsContentRow>
          <p role="status" class="text-control">
            {notice}
          </p>
        </SettingsContentRow>
      </Show>
    </SettingsGroup>
  );
}

function VersionValue(props: { version: string; status: () => string }): Child {
  return (
    <span class="flex flex-wrap items-baseline gap-x-2">
      <code class="font-mono text-code">{props.version}</code>
      <span role="status" class="text-meta">
        {props.status}
      </span>
    </span>
  );
}

function WebVersionRow(props: { versions: () => Versions | null }): Child {
  const confirm = signal(false);
  const available = computed(() => webUpdateAvailable(props.versions()));
  const status = () => {
    const deployed = props.versions()?.web;
    if (!deployed || WEB_BUILD.version === "unknown") return UPDATE_LABELS.unknown;
    return available()
      ? text("versions.host.newVersion", { version: deployed.version })
      : UPDATE_LABELS.current;
  };
  return (
    <>
      <SettingsRow
        label="Stoa"
        description={<VersionValue version={WEB_BUILD.version} status={status} />}
      >
        <Show when={available}>
          <Button variant="outline" onClick={() => confirm.set(true)}>
            <RefreshCw /> {text("versions.app.reload")}
          </Button>
        </Show>
      </SettingsRow>
      <WebUpdateDialog open={confirm} onOpenChange={confirm.set} />
    </>
  );
}

function InstalledVersionRow(props: {
  app: InstalledApp;
  releases: () => Releases | null | undefined;
  onError: Report;
}): Child {
  const { app } = props;
  const release = computed(() => appRelease(app, props.releases()));
  const updater = appUpdater(app, props.onError);
  const available = () => release().state === "available" && installsItself(app, release().latest);
  const status = () => {
    const progress = updater.status();
    if (progress) return progress;
    if (props.releases() === undefined) return text("versions.app.checking");
    const { state, latest } = release();
    return state === "available" && latest
      ? text("versions.host.newVersion", { version: latest.version })
      : UPDATE_LABELS[state];
  };
  return (
    <SettingsRow
      label="Stoa"
      description={<VersionValue version={app.shellVersion} status={status} />}
    >
      <Show when={available}>
        <Button
          variant="outline"
          disabled={updater.busy}
          aria-label={() =>
            text("versions.app.updateTo", { version: String(release().latest?.version) })
          }
          onClick={() => {
            const latest = untrack(release).latest;
            if (latest) void updater.update(latest.version);
          }}
        >
          {() => (updater.busy() ? <LoaderCircle class="animate-spin" /> : <RefreshCw />)}
          {text("versions.app.update")}
        </Button>
      </Show>
    </SettingsRow>
  );
}

/** Asks before installing `release` over the installed app, then shows the install's steps until
 * the app closes or restarts; it stays open while the install runs. */
export function AppUpdateDialog(props: {
  app: InstalledApp;
  release: ReleaseDownload;
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
}): Child {
  const { app, release } = props;
  const error = signal<string | null>(null);
  const updater = appUpdater(app, error.set);
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(open, details) => {
        if (!open && untrack(updater.busy)) {
          details.cancel();
          return;
        }
        if (!open) error.set(null);
        props.onOpenChange(open);
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>{text("versions.app.dialogTitle")}</AlertDialogTitle>
        <AlertDialogDescription>
          {text(
            app.platform === "android"
              ? "versions.app.dialogDescriptionAndroid"
              : "versions.app.dialogDescription",
            { from: app.shellVersion, to: release.version },
          )}
        </AlertDialogDescription>
        <Show when={updater.status}>
          <p role="status" class="text-meta text-muted-foreground">
            {updater.status}
          </p>
        </Show>
        <Show when={error}>
          <Alert>{error}</Alert>
        </Show>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={updater.busy}>
            {text("versions.app.later")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={updater.busy}
            onClick={() => void updater.update(release.version)}
          >
            {() => (updater.busy() ? <LoaderCircle class="animate-spin" /> : null)}
            {text("versions.app.update")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Installs a newer release over `app` through its shell, keeping the step for a status line and
 * reporting a failure, after recording it, through `onError`. */
function appUpdater(app: InstalledApp, onError: Report) {
  const progress = signal<UpdateProgress | null>(null);
  async function update(version: string) {
    onError(null);
    progress.set({ phase: "checking" });
    try {
      const found = await checkAppUpdate();
      if (found === null) throw new AppUpdateError("unavailable", "No newer package");
      progress.set({ phase: "downloading", percent: null });
      await installAppUpdate(found, (event) => {
        if (event.type === "progress")
          progress.set({
            phase: "downloading",
            percent: event.total
              ? Math.min(100, Math.floor((event.downloaded / event.total) * 100))
              : null,
          });
        else progress.set({ phase: event.type });
      });
      progress.set({ phase: "restarting" });
    } catch (reason) {
      const code = reason instanceof AppUpdateError ? reason.code : "internal";
      recordTelemetry(`${app.platform === "android" ? "android" : "desktop"}.app_update_failed`, {
        tags: { code, version },
      });
      progress.set(null);
      onError(updateFailure(code, app.platform));
    }
  }
  return {
    busy: () => progress() !== null,
    status: () => {
      const current = progress();
      return current ? progressLabel(current, app.platform) : null;
    },
    update,
  };
}

function Diagnostics(props: {
  app: () => InstalledApp | null;
  versions: () => Versions | null;
}): Child {
  const agents = hostAgents();
  const lines = computed(() => {
    const app = props.app();
    const versions = props.versions();
    return [
      ...(app
        ? [[text("versions.diagnostics.app"), `${app.shellVersion} · ${app.platform}`] as const]
        : []),
      [text("versions.diagnostics.currentWeb"), buildLabel(WEB_BUILD)],
      [text("versions.diagnostics.deployedWeb"), buildLabel(versions?.web)],
      [text("versions.diagnostics.server"), buildLabel(versions?.server)],
      [
        text("versions.diagnostics.latestHost"),
        versions?.latestDaemon?.version ?? UPDATE_LABELS.unknown,
      ],
      // Keep machine names, paths and custom labels out of copied diagnostics.
      ...Object.values(agents().inventories).flatMap((inventory, index) =>
        inventory.agents.flatMap(({ id, cli }) =>
          cli?.installed ? [[`Host ${index + 1} · ${id}`, cli.installed] as const] : [],
        ),
      ),
    ] as const;
  });
  const feedback = signal("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        untrack(lines)
          .map(([label, value]) => `${label}: ${value}`)
          .join("\n"),
      );
      feedback.set(text("versions.diagnostics.copied"));
    } catch {
      feedback.set(text("versions.diagnostics.copyFailed"));
    }
  }
  return (
    <SettingsDisclosure label={text("versions.diagnostics.title")}>
      <SettingsContentRow>
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-code select-text">
          <For each={lines} keyBy={([label]) => label}>
            {(line) => (
              <div class="col-span-2 grid grid-cols-subgrid">
                <dt class="text-muted-foreground">{() => line()[0]}</dt>
                <dd>
                  <code class="font-mono wrap-anywhere">{() => line()[1]}</code>
                </dd>
              </div>
            )}
          </For>
        </dl>
        <div class="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => void copy()}>
            {text("versions.diagnostics.copy")}
          </Button>
          <span class="text-meta text-muted-foreground" role="status">
            {feedback}
          </span>
        </div>
      </SettingsContentRow>
    </SettingsDisclosure>
  );
}

type UpdateProgress =
  | { phase: "checking" | "permission" | "installing" | "confirming" | "restarting" }
  | { phase: "downloading"; percent: number | null };

function progressLabel(progress: UpdateProgress, platform: NativePlatform) {
  switch (progress.phase) {
    case "checking":
      return text("versions.progress.checking");
    case "permission":
      // Android's per-app "Install unknown apps" switch.
      return text("versions.progress.permission");
    case "downloading":
      return progress.percent === null
        ? text("versions.progress.downloading")
        : text("versions.progress.downloadingPercent", { percent: progress.percent });
    case "installing":
      // The Windows installer closes the app, installs and opens it again; Android ends the app
      // when it replaces it.
      return platform === "windows"
        ? text("versions.progress.installingWindows")
        : platform === "android"
          ? text("versions.progress.installingAndroid")
          : text("versions.progress.installing");
    case "confirming":
      return text("versions.progress.confirming");
    case "restarting":
      return text("versions.progress.restarting");
  }
}

function updateFailure(code: string, platform: NativePlatform) {
  switch (code) {
    case "unavailable":
      return text("versions.failure.unavailable");
    case "network":
      return text("versions.failure.network");
    case "checksum":
      return text("versions.failure.checksum");
    case "signature":
      return platform === "android"
        ? text("versions.failure.signatureAndroid")
        : text("versions.failure.signature");
    case "permission":
      return platform === "android"
        ? text("versions.failure.permissionAndroid")
        : text("versions.failure.permission");
    case "blocked":
      return text("versions.failure.blocked");
    case "verification":
      return text("versions.failure.verification");
    case "aborted":
      return text("versions.failure.aborted");
    case "storage":
      return text("versions.failure.storage");
    case "busy":
      return text("versions.failure.busy");
    default:
      return text("versions.failure.other");
  }
}

/** Uses the system browser or Android download manager when the native WebView owns the link. */
async function saveInApp(download: ReleaseDownload): Promise<string | null> {
  const url = new URL(download.url, window.location.href);
  const environment = await nativeEnvironment().catch(() => null);
  if (environment?.platform !== "android" || url.origin !== window.location.origin) {
    await openExternalUrl(url.href);
    return null;
  }
  await startAndroidDownload({ url: url.href, fileName: download.name });
  return text("versions.app.downloadStarted", { name: download.name });
}
