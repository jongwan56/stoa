import { type Accessor, onCleanup, signal } from "@stoa/view";

/** Settings pages. `index` lists the others on narrow screens; wide screens show the first page
 * beside the navigation instead. Keyboard shortcuts open from About. */
export type SettingsRoute =
  | { section: "index" }
  | { section: "device" }
  | { section: "display" }
  | { section: "host"; hostId: string }
  | { section: "about" }
  | { section: "shortcuts" };

export function settingsRouteFromPath(pathname: string): SettingsRoute | null {
  if (/^\/settings\/?$/.test(pathname)) return { section: "index" };
  if (/^\/settings\/device\/?$/.test(pathname)) return { section: "device" };
  if (/^\/settings\/display\/?$/.test(pathname)) return { section: "display" };
  if (/^\/settings\/about\/?$/.test(pathname)) return { section: "about" };
  if (/^\/settings\/shortcuts\/?$/.test(pathname)) return { section: "shortcuts" };
  const host = pathname.match(/^\/settings\/hosts\/([^/]+)\/?$/);
  if (!host?.[1]) return null;
  try {
    return { section: "host", hostId: decodeURIComponent(host[1]) };
  } catch {
    return null;
  }
}

/** The address prefix the page is served under: empty at a host's root, else a sub-path such as
 * a static demo's (Vite's `base`). Settings paths are the app's own; the address bar adds it. */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/** The app path the address bar shows. */
function currentPath() {
  const { pathname } = window.location;
  return BASE && pathname.startsWith(`${BASE}/`) ? pathname.slice(BASE.length) : pathname;
}

export function hostSettingsPath(hostId: string) {
  return `/settings/hosts/${encodeURIComponent(hostId)}`;
}

export function parentSettingsPath(route: SettingsRoute): string | null {
  if (route.section === "index") return null;
  if (route.section === "shortcuts") return "/settings/about";
  return "/settings";
}

/** Follow the browser's Settings entries. Only traverse entries this instance pushed:
 * a directly loaded Settings page may have a different site immediately behind it. */
export function settingsRoute() {
  const browser = window.history;
  const route = signal<SettingsRoute | null>(settingsRouteFromPath(currentPath()));
  let session = crypto.randomUUID();
  let paths = [currentPath()];
  let index = 0;
  // Forward can re-enter Settings after Back returns to the workspace it was opened from.
  const reopen = signal(false);
  let pending = false;
  let closing = false;

  function replace(path: string) {
    browser.replaceState(browser.state, "", BASE + path);
    paths[index] = path;
    route.set(settingsRouteFromPath(path));
  }
  function go(target: number) {
    if (pending || target === index || target < 0 || target >= paths.length) return;
    pending = true;
    browser.go(target - index);
  }
  function navigateSettings(path: string) {
    const next = settingsRouteFromPath(path);
    if (!next || pending || currentPath() === path) return;
    reopen.set(false);
    if (!route.peek()) {
      session = crypto.randomUUID();
      paths = [currentPath()];
      index = 0;
    }
    browser.pushState({ stoaSettings: true, session, index: index + 1 }, "", BASE + path);
    index++;
    paths.splice(index, paths.length - index, path);
    route.set(next);
  }
  function exitSettings() {
    reopen.set(false);
    if (!route.peek()) {
      if (currentPath() === "/open") replace("/");
      return;
    }
    if (!index && !pending) {
      replace("/");
      return;
    }
    closing = true;
    go(0);
  }
  function backSettings() {
    const current = route.peek();
    if (!current || pending) return;
    if (index > 0) go(index - 1);
    else replace(parentSettingsPath(current) ?? "/");
  }
  function upSettings(path: string) {
    if (pending) return;
    const parent = paths.slice(0, index).lastIndexOf(path);
    if (parent >= 0) go(parent);
    else replace(path);
  }
  function syncRoute() {
    pending = false;
    const state = browser.state;
    const path = currentPath();
    if (state?.session === session && paths[state.index] === path) index = state.index;
    else {
      index = 0;
      if (paths[0] !== path) paths = [path];
    }
    reopen.set(
      !closing &&
        route.peek() !== null &&
        path === paths[0] &&
        !settingsRouteFromPath(path) &&
        paths.length > 1,
    );
    if (closing) {
      if (index > 0) {
        go(0);
        return;
      }
      closing = false;
      // A directly loaded Settings route was the first entry of this visit.
      if (settingsRouteFromPath(path)) {
        replace("/");
        return;
      }
    }
    route.set(settingsRouteFromPath(path));
  }
  window.addEventListener("popstate", syncRoute);
  onCleanup(() => window.removeEventListener("popstate", syncRoute));
  return {
    settingsRoute: route as Accessor<SettingsRoute | null>,
    navigateSettings,
    openSettings: () => navigateSettings("/settings"),
    exitSettings,
    backSettings,
    upSettings,
    canReopenSettings: reopen as Accessor<boolean>,
    forgetSettingsForward: () => reopen.set(false),
    canForwardSettings: () => !pending && index + 1 < paths.length,
    forwardSettings: () => go(index + 1),
  };
}
