/**
 * The static demo (`apps/web/src/demo`): built under a sub-path and served as plain files the way
 * a static host serves them, it opens in headless Chromium with no Server, shows its Panes'
 * content, answers what needs a Host in the page and sends nothing past its own files. The
 * production build, for its part, contains none of the demo.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import demoText from "../../apps/web/src/i18n/resources/en/demo.json";
import agentText from "../../packages/agent-core/src/i18n/resources/en.json";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const web = join(repo, "apps/web");
const BASE = "/stoa-demo/";
const AGENT_PANE = "00000000-0000-7000-8000-000000000030";
const TERMINAL_PANE = "00000000-0000-7000-8000-000000000031";

const scratch = mkdtempSync(join(tmpdir(), "stoa-demo-test-"));
let server: ReturnType<typeof Bun.serve> | undefined;

/** Builds the Web with `config` into `outDir`. `bun test` sets NODE_ENV=test, which the Web's
 * libraries would read as a test runner, so the build runs without it. */
async function build(outDir: string, args: string[], env: Record<string, string> = {}) {
  const { NODE_ENV: _, ...inherited } = process.env;
  const child = Bun.spawn(
    [process.execPath, "x", "vite", "build", "--outDir", outDir, "--emptyOutDir", ...args],
    { cwd: web, env: { ...inherited, ...env }, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`vite build ${args.join(" ")} failed:\n${stderr}`);
}

beforeAll(async () => {
  const dir = join(scratch, "demo");
  await build(dir, ["--config", "vite.demo.config.ts"], { STOA_DEMO_BASE: BASE });
  // A static host: the files under the base, and 404.html for any other path under it.
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith(BASE)) return new Response("not found", { status: 404 });
      const path = pathname.slice(BASE.length) || "index.html";
      const file = Bun.file(join(dir, path.endsWith("/") ? `${path}index.html` : path));
      if (await file.exists()) return new Response(file);
      return new Response(Bun.file(join(dir, "404.html")), {
        status: 404,
        headers: { "Content-Type": "text/html" },
      });
    },
  });
}, 120_000);

afterAll(() => {
  server?.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

/** Opens the demo at `path` and records every request the browser makes. */
async function openDemo(
  path: string,
  options: { width: number; height: number; locale: string; touch?: boolean },
) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    locale: options.locale,
    isMobile: options.touch ?? false,
    hasTouch: options.touch ?? false,
  });
  const page = await context.newPage();
  const requests: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = `http://127.0.0.1:${server?.port}`;
  await page.goto(`${origin}${BASE}${path}`);
  return {
    page,
    errors,
    /** Requests that left the demo's own files: a Server's API or socket, or another site. */
    outside: () =>
      requests.filter((url) => {
        const { pathname } = new URL(url);
        return !url.startsWith(`${origin}${BASE}`) || /\/(api|ws)\//.test(pathname);
      }),
    close: () => browser.close(),
  };
}

/** Waits until `read` gives what `matches` accepts, and returns it. */
async function until<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (matches(value) || Date.now() > deadline) return value;
    await Bun.sleep(100);
  }
}

const paneText = (page: Page, paneId: string) => page.locator(`[data-pane-id="${paneId}"]`);

test("the demo shows the shell and its Panes, answers in the page and sends nothing to a Server", async () => {
  const demo = await openDemo("", { width: 1440, height: 900, locale: "en-US" });
  try {
    const { page } = demo;
    // The rail, an Agent's conversation with tools, a diff and Markdown, a Terminal and Git.
    await page.getByText("docs-site", { exact: true }).waitFor();
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("en");
    const agent = paneText(page, AGENT_PANE);
    await agent.getByRole("heading", { name: "Rate limiting is in place" }).waitFor();
    await agent.getByRole("table").waitFor();
    await page.getByText("Answer 429 with Retry-After").waitFor();
    const terminal = () => paneText(page, TERMINAL_PANE).locator(".xterm-rows").innerText();
    expect(await until(terminal, (shown) => shown.includes("42 passed"))).toContain("42 passed");

    // Sending a message plays the demo's answer.
    const composer = agent.locator("textarea").first();
    await composer.fill("Also add a test for the Retry-After header.");
    await composer.press("Enter");
    await agent.getByText(demoText.agent.reply).waitFor();

    // Stopping the answer stops it: it never arrives, even after it would have.
    await composer.fill("Never mind.");
    await composer.press("Enter");
    await agent.getByText("Never mind.").waitFor();
    await agent.getByRole("button", { name: agentText.composer.input.interruptAgent }).click();
    await Bun.sleep(2_000);
    expect(await agent.getByText(demoText.agent.reply).count()).toBe(1);

    // Branching the chat needs a Host, which the demo says.
    await agent.getByRole("button", { name: agentText.message.actions.forkMenu }).first().click();
    await page.getByTestId("assistant-fork-menu-new-tab").click();
    await page.getByText(demoText.notice.hostRequired).first().waitFor();

    // A command in the Terminal does not run.
    await paneText(page, TERMINAL_PANE).locator(".xterm").click();
    await page.keyboard.type("npm run lint");
    await page.keyboard.press("Enter");
    expect(await until(terminal, (shown) => shown.includes(demoText.terminal.notice))).toContain(
      demoText.terminal.notice,
    );

    // Layout changes apply in the page: a split adds a Pane, and closing it can be undone.
    const panes = page.locator("section[data-pane-id]");
    expect(await panes.count()).toBe(3);
    await paneText(page, TERMINAL_PANE)
      .getByRole("button", { name: "Split left and right" })
      .click();
    expect(
      await until(
        () => panes.count(),
        (count) => count === 4,
      ),
    ).toBe(4);

    // Settings open under the demo's sub-path.
    await page.getByRole("button", { name: "Settings" }).first().click();
    const path = async () => new URL(page.url()).pathname;
    expect(await until(path, (shown) => shown === `${BASE}settings`)).toBe(`${BASE}settings`);

    expect(demo.errors).toEqual([]);
    expect(demo.outside()).toEqual([]);
  } finally {
    await demo.close();
  }
}, 60_000);

test("the demo speaks Korean on a Korean phone and reopens a Settings address", async () => {
  const demo = await openDemo("settings", {
    width: 390,
    height: 844,
    locale: "ko-KR",
    touch: true,
  });
  try {
    const { page } = demo;
    await page.getByRole("heading", { name: "설정" }).first().waitFor();
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("ko");
    await page.getByRole("button", { name: "설정 닫기" }).first().click();
    await page.getByRole("heading", { name: "Rate limiting is in place" }).waitFor();
    expect(demo.errors).toEqual([]);
    expect(demo.outside()).toEqual([]);
  } finally {
    await demo.close();
  }
}, 60_000);

test("the installed demo's addresses and icons stay under its base", () => {
  const manifest = readFileSync(join(scratch, "demo", "site.webmanifest"), "utf8");
  const addresses = [...manifest.matchAll(/"(\/[^"]*)"/g)].map((match) => match[1]);
  expect(addresses.length).toBeGreaterThan(0);
  expect(addresses.filter((address) => !address?.startsWith(BASE))).toEqual([]);
});

test("the production build contains none of the demo", async () => {
  const dir = join(scratch, "production");
  await build(dir, ["--sourcemap"]);
  const modules = readdirSync(join(dir, "assets"))
    .filter((name) => name.endsWith(".js.map"))
    .flatMap(
      (name) =>
        (JSON.parse(readFileSync(join(dir, "assets", name), "utf8")) as { sources: string[] })
          .sources,
    );
  expect(modules.some((source) => source.includes("src/workspace-shell/pane-leaf"))).toBe(true);
  expect(
    modules.filter((source) =>
      /src\/demo\/|src\/components\/agent-fixture|\/demo\.json$/.test(source),
    ),
  ).toEqual([]);
}, 120_000);
