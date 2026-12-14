/**
 * Drives the development Agent fixture (`/?agentFixtures=stoa&state=<name>`) in headless Chromium
 * for the Agent Pane browser suite. Tests find the Pane's elements the way a user does, by role,
 * accessible name and text, so they hold for any implementation of the same screen.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type Locator,
  type Page,
} from "playwright-core";
import { BROWSER_LOCALE, text } from "../browser-text";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface Profile {
  name: "desktop" | "tablet" | "phone";
  width: number;
  height: number;
  touch: boolean;
  deviceScaleFactor: number;
  /** The visual viewport height while the on-screen keyboard is up. */
  keyboardHeight: number;
}

/** A mouse-driven desktop; an 11-inch tablet in landscape, which gets the desktop layout with
 * touch input; and a phone in portrait. */
export const PROFILES: Profile[] = [
  {
    name: "desktop",
    width: 1440,
    height: 900,
    touch: false,
    deviceScaleFactor: 1,
    keyboardHeight: 900,
  },
  {
    name: "tablet",
    width: 1180,
    height: 820,
    touch: true,
    deviceScaleFactor: 2,
    keyboardHeight: 420,
  },
  {
    name: "phone",
    width: 390,
    height: 844,
    touch: true,
    deviceScaleFactor: 3,
    keyboardHeight: 500,
  },
];

/** The profiles this run covers: all, or `STOA_AGENT_UI_PROFILES=desktop,tablet`. */
export function selectedProfiles() {
  const only = process.env.STOA_AGENT_UI_PROFILES?.split(",");
  return PROFILES.filter((profile) => !only || only.includes(profile.name));
}

export function contextOptions(profile: Profile, colorScheme: "light" | "dark" = "light") {
  return {
    viewport: { width: profile.width, height: profile.height },
    // The screen stays the same size while the keyboard shrinks the viewport, as on a device.
    screen: { width: profile.width, height: profile.height },
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.touch,
    hasTouch: profile.touch,
    colorScheme,
    locale: BROWSER_LOCALE,
    timezoneId: "Asia/Seoul",
    permissions: ["clipboard-read", "clipboard-write"],
  };
}

/** The dev server this run started: `bun run dev` and the process group it runs Vite in. */
let server: { pid: number; group: number } | null = null;
let base = process.env.STOA_AGENT_UI_BASE ?? "";
/** Set once the run ends, so nothing starts again. */
let stopping = false;
/** The browsers tests launched and have not closed yet. */
const openBrowsers = new Set<Browser>();

async function freePort() {
  return new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (typeof address === "object" && address ? done(address.port) : fail()));
    });
  });
}

/** Whether a process, or with a negative id a process group, still exists. */
function exists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Starts the Web dev server (`mise run web:dev`) on a free port. `bun test` ends every process
 * it started when a test times out, which would fail every later test, so the server is the child
 * of a shell that exits at once, and runs in that shell's process group. */
async function startServer() {
  const port = await freePort();
  // `bun test` sets NODE_ENV=test, which the App's libraries read as a test runner.
  const { NODE_ENV: _, ...env } = process.env;
  const command = [process.execPath, "run", "dev", "--port", String(port), "--strictPort"];
  // The shell prints the server's process id; the server writes to the shell's stderr.
  const launcher = spawn("/bin/sh", ["-c", '"$@" >&2 & echo $!', "sh", ...command], {
    cwd: join(repo, "apps/web"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  launcher.stderr?.on("data", (chunk) => {
    output += chunk;
  });
  let printed = "";
  for await (const chunk of launcher.stdout ?? []) printed += chunk;
  if (!launcher.pid || !printed.trim()) throw new Error(`Web dev server did not start:\n${output}`);
  const started = { pid: Number(printed), group: launcher.pid };
  server = started;
  base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (!exists(started.pid)) throw new Error(`Web dev server exited:\n${output}`);
    try {
      if ((await fetch(base)).ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`Web dev server did not start:\n${output}`);
    await Bun.sleep(200);
  }
}

async function stopServer() {
  const stopped = server;
  server = null;
  if (!stopped) return;
  // Vite runs as a child of `bun run`, and outlives it when that alone was killed: end the group.
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-stopped.group, name);
    } catch {}
  };
  signal("SIGTERM");
  const deadline = Date.now() + 10_000;
  while (exists(-stopped.group)) {
    if (Date.now() > deadline) signal("SIGKILL");
    await Bun.sleep(50);
  }
}

/** Launches a browser for one test. Playwright would close it on SIGINT, SIGTERM or SIGHUP and let
 * the run go on, failing every remaining test; the suite ends the run on those itself. */
function launchBrowser() {
  return chromium.launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
}

/** Vite optimizes dependencies as pages first ask for them and reloads the page when it finds new
 * ones; opens the screens that load their own modules once so tests do not pay for it. */
async function warm() {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ locale: BROWSER_LOCALE });
    for (const [state, ready] of [
      ["markdown", page.getByRole("button", { name: "소스 보기" })],
      ["files", page.getByText("sample.md", { exact: true })],
      ["file", page.getByText("export const retries = 3;")],
      ["settings", page.getByRole("switch", { name: "Vim 키 바인딩" })],
    ] as const) {
      await page.goto(`${base}/?agentFixtures=stoa&state=${state}`);
      await ready.waitFor({ timeout: 120_000 });
    }
  } finally {
    await browser.close();
  }
}

let stopsOnSignals = false;

/** Starts the Web dev server unless `STOA_AGENT_UI_BASE` names a running one; again for each
 * round of `--rerun-each`. A signal that ends the run stops the server, which runs in its own
 * process group, and the browsers. */
export async function startSuite() {
  if (!stopsOnSignals)
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.once(signal, () => {
        console.error(`\nThe Agent UI browser suite got ${signal} and stops.`);
        void stopSuite().finally(() => process.exit(128 + constants.signals[signal]));
      });
  stopsOnSignals = true;
  stopping = false;
  await ensureSuite();
}

/** Run before each test: starts the dev server again if it went away during an earlier test, as
 * when another program kills it, so only that test fails. */
export async function ensureSuite() {
  if (stopping || process.env.STOA_AGENT_UI_BASE) return;
  if (server && exists(server.pid)) return;
  await stopServer();
  await startServer();
  await warm();
}

/** Run after each test: closes the browsers it left open. A test that times out keeps running in
 * the background; closing its browser ends it before the next test starts. */
export async function closeLeftovers() {
  const left = [...openBrowsers];
  openBrowsers.clear();
  await Promise.all(left.map((browser) => browser.close().catch(() => {})));
}

export async function stopSuite() {
  stopping = true;
  await closeLeftovers();
  await stopServer();
}

export function suiteBase() {
  return base;
}

/** The original composer's editor. */
export const COMPOSER = text("composer.input.accessibilityLabel");

/** A fixture page in one profile. */
export class Fixture {
  constructor(
    readonly profile: Profile,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly cdp: CDPSession,
    readonly errors: string[],
  ) {}

  get touch() {
    return this.profile.touch;
  }

  composer() {
    return this.page.getByRole("textbox", { name: COMPOSER });
  }

  /** Presses an element as this profile's user does: a tap on touch screens, else a click. */
  async press(locator: Locator) {
    if (this.touch) await locator.tap();
    else await locator.click();
  }

  /** Opens a state in this page, as a reload or a link to it does. */
  async goto(state: string, ready?: (fixture: Fixture) => Locator) {
    await this.page.goto(`${base}/?agentFixtures=stoa&state=${state}`);
    await (ready ?? ((fixture) => fixture.composer()))(this).waitFor();
  }

  async reload(ready: (fixture: Fixture) => Locator) {
    await this.page.reload();
    await ready(this).waitFor();
  }

  /** The original protocol requests and Stoa commands the fixture Host received. */
  async requests(): Promise<Record<string, unknown>[]> {
    return this.page.evaluate(
      () =>
        (window as unknown as { stoaAgentFixture?: { requests: Record<string, unknown>[] } })
          .stoaAgentFixture?.requests ?? [],
    );
  }

  /** Where the Pane asked Stoa to open a Pane. */
  async navigations(): Promise<Record<string, unknown>[]> {
    return this.page.evaluate(
      () =>
        (window as unknown as { stoaAgentFixture?: { navigations: Record<string, unknown>[] } })
          .stoaAgentFixture?.navigations ?? [],
    );
  }

  /** Waits for the first received request `match` accepts. */
  async request(match: (request: Record<string, unknown>) => boolean, what = "request") {
    return eventually(async () => {
      const found = (await this.requests()).find(match);
      if (!found) throw new Error(`The fixture Host received no ${what}`);
      return found;
    });
  }

  /** The original protocol requests of `type`. */
  async protocol(type: string) {
    return (await this.requests()).filter((request) => request.type === type);
  }

  /** the Host send commands the fixture Host received. */
  async sends() {
    return (await this.requests()).filter((request) => request.method === "send");
  }

  /** The file chooser `open` brings up. Playwright starts intercepting file choosers only once
   * something listens for one, and sends the page that request without waiting for it; input
   * events reach the page another way, so on a busy page a key press can open the chooser first,
   * and headless Chromium then cancels it unseen. A call through the page after listening returns
   * only once the page has taken the earlier request. */
  async fileChooser(open: () => Promise<unknown>) {
    const [chooser] = await Promise.all([
      this.page.waitForEvent("filechooser"),
      this.page.evaluate(() => undefined).then(open),
    ]);
    return chooser;
  }

  /** Shrinks the viewport as an on-screen keyboard does: the screen keeps its size. */
  async openKeyboard() {
    if (!this.touch) throw new Error("Only touch profiles have an on-screen keyboard");
    await this.metrics(this.profile.keyboardHeight);
    await this.page.waitForFunction(() => document.documentElement.dataset.keyboard === "open");
  }

  async closeKeyboard() {
    await this.metrics(this.profile.height);
    await this.page.waitForFunction(() => document.documentElement.dataset.keyboard !== "open");
  }

  /** The page's pixel ratio before any keyboard, which the keyboard keeps. */
  private pixelRatio?: number;

  private async metrics(height: number) {
    this.pixelRatio ??= await this.page.evaluate(() => window.devicePixelRatio);
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: this.profile.width,
      height,
      deviceScaleFactor: this.pixelRatio,
      mobile: this.touch,
      screenWidth: this.profile.width,
      screenHeight: this.profile.height,
    });
  }

  /** An Enter from an on-screen keyboard, which reports no physical key. */
  async onScreenEnter() {
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "",
      text: "\r",
      unmodifiedText: "\r",
      windowsVirtualKeyCode: 13,
    });
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "",
      windowsVirtualKeyCode: 13,
    });
  }

  /** Composes `text` with an IME, presses Enter to commit it, as Korean input does. */
  async composeWithEnter(text: string) {
    await this.cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    // While a composition is open the browser reports Enter as key code 229 (Process).
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
    await this.cdp.send("Input.insertText", { text });
    await this.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    });
  }

  /** A PNG of the viewport as it is now, including an emulated keyboard's smaller viewport. */
  async screenshot() {
    const { data } = await this.cdp.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  }

  /** Waits until `locator` stops moving, as a sheet does once its open animation ends: no layer
   * around it is entering or animating, and its box stays put for a moment, since a sheet can hold
   * its starting place for a few slow frames before it slides in. */
  async settled(locator: Locator) {
    let previous = "";
    let since = 0;
    await eventually(async () => {
      // A layer that is still entering, or whose transition is running, has not arrived yet.
      const entering = await locator.evaluate(
        (element) =>
          element.closest("[data-starting-style], [data-ending-style]") !== null ||
          document.getAnimations().some((animation) => {
            const target = (animation.effect as KeyframeEffect | null)?.target;
            return (
              animation.playState === "running" &&
              animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY &&
              target instanceof Element &&
              target.contains(element)
            );
          }),
      );
      if (entering) {
        since = Date.now();
        throw new Error("Still entering");
      }
      const box = await locator.boundingBox();
      const current = JSON.stringify(box);
      if (box === null || current !== previous) {
        previous = current;
        since = Date.now();
        throw new Error("Still moving");
      }
      if (Date.now() - since < 300) throw new Error("Still moving");
    }, 5_000);
  }

  /** Whether a press at the middle of `locator`, scrolled into view, reaches it: it is not
   * covered and takes pointer events. */
  async hittable(locator: Locator) {
    return locator.evaluate((element) => {
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return hit !== null && (hit === element || element.contains(hit));
    });
  }

  /** Presses a control in a sheet or menu after it settles, failing if a press would miss it. */
  async pressSettled(locator: Locator) {
    await locator.waitFor();
    await this.settled(locator);
    // An opening menu or sheet may still fade in after it stops moving.
    await eventually(async () => {
      if (!(await this.hittable(locator)))
        throw new Error(`${locator} is covered or does not take presses`);
    }, 2_000);
    await this.press(locator);
  }

  /** Closes the page, and the browser the harness launched for it. */
  async close() {
    await this.context.close();
    const browser = this.context.browser();
    if (browser && openBrowsers.has(browser)) await browser.close();
  }
}

/** How many times slower the page's CPU runs: `STOA_AGENT_UI_CPU_THROTTLE=4` puts every page
 * under load, as a busy machine does. */
const cpuThrottle = Number(process.env.STOA_AGENT_UI_CPU_THROTTLE ?? 1);

/** Opens `state` of the Agent fixture in `profile`, in a browser of its own so nothing of an
 * earlier test reaches it, waiting for `ready` (the composer). */
export async function openFixture(
  profile: Profile,
  state: string,
  options: {
    ready?: (fixture: Fixture) => Locator;
    colorScheme?: "light" | "dark";
  } = {},
) {
  const browser = await launchBrowser();
  openBrowsers.add(browser);
  browser.on("disconnected", () => openBrowsers.delete(browser));
  try {
    const context = await browser.newContext(contextOptions(profile, options.colorScheme));
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    if (cpuThrottle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle });
    const fixture = new Fixture(profile, context, page, cdp, errors);
    await fixture.goto(state, options.ready);
    return fixture;
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Runs `body` against a fresh fixture page and closes it afterwards. */
export async function withFixture(
  profile: Profile,
  state: string,
  body: (fixture: Fixture) => Promise<void>,
  options?: Parameters<typeof openFixture>[2],
) {
  const fixture = await openFixture(profile, state, options);
  try {
    await body(fixture);
  } finally {
    await fixture.close();
  }
}

/** Retries `check` until it stops throwing. */
export async function eventually<T>(check: () => Promise<T>, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

/** How many pixels of `png`, a screenshot of `page`, in the CSS-pixel rectangle differ from its
 * most common color, decoded by the page's own image decoder. */
export async function changedPixels(
  page: Page,
  png: Buffer,
  rect: { x: number; y: number; width: number; height: number },
) {
  return page.evaluate(
    async ({ data, rect }) => {
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      // Screenshots come at the device's pixel ratio or at CSS pixels, depending on emulation.
      const scale = bitmap.width / window.innerWidth;
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No 2D context");
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(
        Math.round(rect.x * scale),
        Math.round(rect.y * scale),
        Math.round(rect.width * scale),
        Math.round(rect.height * scale),
      ).data;
      const counts = new Map<number, number>();
      for (let index = 0; index < pixels.length; index += 4) {
        const color =
          ((pixels[index] ?? 0) << 16) | ((pixels[index + 1] ?? 0) << 8) | (pixels[index + 2] ?? 0);
        counts.set(color, (counts.get(color) ?? 0) + 1);
      }
      let background = 0;
      let most = 0;
      for (const [color, count] of counts)
        if (count > most) {
          most = count;
          background = color;
        }
      let changed = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        const distance =
          Math.abs((pixels[index] ?? 0) - ((background >> 16) & 255)) +
          Math.abs((pixels[index + 1] ?? 0) - ((background >> 8) & 255)) +
          Math.abs((pixels[index + 2] ?? 0) - (background & 255));
        if (distance > 24) changed += 1;
      }
      return changed;
    },
    { data: png.toString("base64"), rect },
  );
}
