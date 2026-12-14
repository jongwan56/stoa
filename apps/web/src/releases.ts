import { type Accessor, effect, onCleanup, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import type {
  ReleaseDownload,
  ReleasePlatform,
  ReleaseProduct,
  Releases,
} from "./generated/v3-http-api.schema";
import { type NativePlatform, nativeEnvironment } from "./native-bridge";
import { serverFetch } from "./protocol-guard";
import type { UpdateState } from "./versions";

export type { ReleaseDownload, Releases } from "./generated/v3-http-api.schema";

// Listed in this order: the apps first, then the Host.
const PRODUCT_LABELS: Record<ReleaseProduct, string> = {
  desktop: text("versions.products.desktop"),
  android: text("versions.products.android"),
  daemon: "Host",
};
const PLATFORM_LABELS = {
  "macos-arm64": "macOS (Apple Silicon)",
  "macos-x64": "macOS (Intel)",
  "linux-x64": "Linux (x64)",
  "linux-arm64": "Linux (ARM64)",
  "windows-x64": "Windows (x64)",
  android: "Android",
} satisfies Record<ReleasePlatform, string>;

export type HostReleasePlatform = Exclude<ReleasePlatform, "android">;
export const hostReleasePlatforms = (Object.keys(PLATFORM_LABELS) as ReleasePlatform[])
  .filter((platform): platform is HostReleasePlatform => platform !== "android")
  .map((value) => ({ value, label: PLATFORM_LABELS[value] }));

export function hostReleaseUrl(origin: string, platform: HostReleasePlatform) {
  return new URL(`/downloads/daemon/${platform}`, origin).href;
}

/** User-Agent Client Hints distinguish native ARM and x64 when the legacy user agent is reduced. */
export function reportedHostPlatform(
  userAgent: string,
  platform: string,
  hints?: { architecture?: string; bitness?: string },
  maxTouchPoints = 0,
): HostReleasePlatform | null {
  if (/Android|iPhone|iPad|CrOS/.test(userAgent)) return null;
  if (hints?.bitness === "32") return null;
  const reported = `${platform} ${userAgent}`;
  if (/Mac/i.test(reported)) {
    // Apple Silicon Macs and iPad desktop browsing can both report MacIntel.
    if (maxTouchPoints > 1) return null;
    if (hints?.architecture === "arm") return "macos-arm64";
    if (hints?.architecture === "x86") return "macos-x64";
    return null;
  }
  const arm =
    hints?.architecture === "arm" ||
    (!hints?.architecture && /armv[78]l|arm64|aarch64/i.test(reported));
  if (/Win/i.test(platform) || /Windows/.test(userAgent)) return arm ? null : "windows-x64";
  if (/Linux/.test(reported)) return arm ? "linux-arm64" : "linux-x64";
  return null;
}

/** The release file an installed app of each platform updates with. */
const APP_RELEASES: Record<NativePlatform, Pick<ReleaseDownload, "product" | "platform">> = {
  macos: { product: "desktop", platform: "macos-arm64" },
  windows: { product: "desktop", platform: "windows-x64" },
  android: { product: "android", platform: "android" },
};
/** The installed Stoa app showing this page, as its native bridge reports it. */
export interface InstalledApp {
  platform: NativePlatform;
  shellVersion: string;
  /** Whether it can install a newer release itself (`appUpdateV1`). */
  canUpdate?: boolean;
}

/** Whether `app` can install `latest` itself: a Desktop app from the release's update package, an
 * Android app from the APK the release is. */
export function installsItself(app: InstalledApp, latest: ReleaseDownload | null) {
  return !!app.canUpdate && !!latest && (app.platform === "android" || !!latest.update);
}
export type AppReleaseState = UpdateState;

export function releaseLabel({ product, platform }: Pick<ReleaseDownload, "product" | "platform">) {
  return platform === "android"
    ? PRODUCT_LABELS[product]
    : `${PRODUCT_LABELS[product]} · ${PLATFORM_LABELS[platform]}`;
}

/** A validated `/api/releases` body in display order, or `null` when any part of it is
 * malformed. Entries of a product or platform this Web does not know, from a newer Server, are
 * left out. */
export function parseReleases(value: unknown): Releases | null {
  if (!value || typeof value !== "object") return null;
  const { checkedAt, downloads } = value as Partial<Releases>;
  if (
    !(checkedAt == null || (Number.isSafeInteger(checkedAt) && checkedAt >= 0)) ||
    !Array.isArray(downloads)
  )
    return null;
  const seen = new Set<string>();
  const known: ReleaseDownload[] = [];
  for (const entry of downloads) {
    if (!isDownload(entry)) return null;
    // An update package this Web cannot read leaves the download as it is.
    const { update, ...rest } = entry;
    const item: ReleaseDownload = isUpdate(update) ? { ...rest, update } : rest;
    if (
      !Object.hasOwn(PRODUCT_LABELS, item.product) ||
      !Object.hasOwn(PLATFORM_LABELS, item.platform)
    )
      continue;
    const key = `${item.product}/${item.platform}`;
    if (seen.has(key)) return null;
    seen.add(key);
    known.push(item);
  }
  const rank = (item: ReleaseDownload) =>
    Object.keys(PRODUCT_LABELS).indexOf(item.product) * 10 +
    Object.keys(PLATFORM_LABELS).indexOf(item.platform);
  known.sort((a, b) => rank(a) - rank(b));
  return { checkedAt: checkedAt ?? null, downloads: known };
}

function isDownload(value: unknown): value is ReleaseDownload {
  if (!value || typeof value !== "object") return false;
  const item = value as ReleaseDownload;
  return (
    typeof item.product === "string" &&
    typeof item.platform === "string" &&
    typeof item.version === "string" &&
    item.version.length > 0 &&
    typeof item.name === "string" &&
    item.name.length > 0 &&
    Number.isSafeInteger(item.size) &&
    item.size >= 0 &&
    typeof item.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(item.sha256) &&
    typeof item.url === "string" &&
    isWebUrl(item.url)
  );
}

function isUpdate(value: unknown): value is NonNullable<ReleaseDownload["update"]> {
  if (!value || typeof value !== "object") return false;
  const update = value as NonNullable<ReleaseDownload["update"]>;
  return (
    typeof update.url === "string" &&
    isWebUrl(update.url) &&
    typeof update.signature === "string" &&
    update.signature.length > 0
  );
}

function isWebUrl(value: string) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** SemVer precedence of `left` against `right` (negative, zero or positive), or `null` when
 * either is not a SemVer version. Build metadata does not count. */
export function compareVersions(left: string, right: string): number | null {
  const a = SEMVER.exec(left);
  const b = SEMVER.exec(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const x = Number(a[index]);
    const y = Number(b[index]);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
    if (x !== y) return x < y ? -1 : 1;
  }
  const pre = (match: RegExpExecArray) => match[4]?.split(".") ?? [];
  const [x, y] = [pre(a), pre(b)];
  // A release ranks above its pre-releases.
  if (!x.length || !y.length) return Number(!x.length) - Number(!y.length);
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const p = x[index];
    const q = y[index];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const numeric = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (numeric[0] && numeric[1]) return Number(p) < Number(q) ? -1 : 1;
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** How the installed app compares with the newest release for its platform. Without that
 * release or a comparable version the state is `unknown`, never `current`. */
export function appRelease(
  app: InstalledApp,
  releases: Releases | null | undefined,
): { state: AppReleaseState; latest: ReleaseDownload | null } {
  const target = APP_RELEASES[app.platform];
  const latest =
    releases?.downloads.find(
      (item) => item.product === target.product && item.platform === target.platform,
    ) ?? null;
  const order = latest ? compareVersions(app.shellVersion, latest.version) : null;
  const state =
    order === null ? "unknown" : order < 0 ? "available" : order > 0 ? "ahead" : "current";
  return { state, latest };
}

/** Quotes a word for POSIX shells unless it is plainly safe as it is. */
function shellWord(value: string) {
  return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Quotes a word for PowerShell unless it is plainly safe as it is. */
function powerShellWord(value: string) {
  return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", "''")}'`;
}

/** The commands that install a Daemon release archive on a new Host for this Server: a POSIX
 * shell's, or on Windows PowerShell's, whose `curl.exe` and `tar` come with Windows. Each step runs
 * only when the one before succeeded, so a failed download never starts an older `stoa.exe`. */
export function daemonInstallCommand(url: string, server: string, platform: ReleasePlatform) {
  if (platform === "windows-x64")
    return `curl.exe -fL ${powerShellWord(url)} -o stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { tar -xzf stoa-daemon.tar.gz; if ($LASTEXITCODE -eq 0) { .\\stoa.exe daemon install --server ${powerShellWord(server)} } }`;
  return `curl -fL ${shellWord(url)} | tar -xz && ./stoa daemon install --server ${shellWord(server)}`;
}

function equalReleases(left: Releases | null | undefined, right: Releases | null | undefined) {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** The Server's release downloads: `undefined` before the first answer and `null` after a
 * failed or malformed one, so nothing stale is claimed. It refreshes when the window regains
 * focus or becomes visible, not on a timer, for as long as the current scope lives. */
export function releases(): Accessor<Releases | null | undefined> {
  const current = signal<Releases | null | undefined>(undefined, { equals: equalReleases });
  let disposed = false;
  let request: AbortController | null = null;
  async function refresh() {
    if (request || document.visibilityState === "hidden") return;
    const controller = new AbortController();
    request = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    let next: Releases | null = null;
    try {
      const response = await serverFetch("/api/releases", {
        cache: "no-store",
        signal: controller.signal,
      });
      next = response.ok ? parseReleases(await response.json()) : null;
    } catch {
      next = null;
    } finally {
      window.clearTimeout(timeout);
      if (request === controller) request = null;
    }
    if (!disposed) current.set(next);
  }
  void refresh();
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  onCleanup(() => {
    disposed = true;
    request?.abort();
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("focus", refresh);
  });
  return current;
}

/** The installed app showing this page, or `null` in a browser or before its handshake. */
export function installedApp(): Accessor<InstalledApp | null> {
  const app = signal<InstalledApp | null>(null);
  let disposed = false;
  nativeEnvironment().then(
    (environment) => {
      if (!disposed && environment)
        app.set({
          platform: environment.platform,
          shellVersion: environment.shellVersion,
          canUpdate: environment.capabilities.includes("appUpdateV1"),
        });
    },
    () => {},
  );
  onCleanup(() => {
    disposed = true;
  });
  return app;
}

/** The release the installed app showing this page can install itself, or `null`. It reads the
 * Server's releases only inside such an app, as `releases` refreshes them, for as long as the
 * current scope lives. */
export function appUpdateRelease(
  app: Accessor<InstalledApp | null>,
): Accessor<ReleaseDownload | null> {
  const found = signal<ReleaseDownload | null>(null, { equals: equalDownloads });
  effect(() => {
    const installed = app();
    if (!installed?.canUpdate) {
      found.set(null);
      return;
    }
    const available = releases();
    effect(() => found.set(installableRelease(installed, available())));
  });
  return found;
}

/** The newer release for `app`'s platform when `app` can install it itself. */
export function installableRelease(
  app: InstalledApp,
  releases: Releases | null | undefined,
): ReleaseDownload | null {
  const { state, latest } = appRelease(app, releases);
  return state === "available" && installsItself(app, latest) ? latest : null;
}

function equalDownloads(left: ReleaseDownload | null, right: ReleaseDownload | null) {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}
