import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const TASKS = "작업 5개 중 2개 완료";
const SUBAGENTS = "1개 실패, 2개 실행 중";
const ARCHIVE_FINISHED = "작업이 끝난 하위 에이전트 보관";
const RUNNING = "에이전트 실행 중";
/** The many subagents of the tracks-many state, in the order their panel lists them. */
const SUBAGENT_ROWS = [
  ARCHIVE_FINISHED,
  "키보드 레이아웃 분석",
  "레이아웃 전환 코드 찾기",
  "실패한 테스트 다시 실행",
  "빌드 로그 정리",
  "오래된 설정 찾기",
];

/** The usage warning of the warnings state, in the App's words. */
const USAGE_WARNING = "주간 한도가 25% 미만 남았습니다.";

const items = (page: Page) => page.getByRole("menuitem");
const pill = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The names of the open panel's rows that can be chosen, in order. */
async function itemNames(page: Page) {
  return items(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("aria-label") || element.textContent?.trim()),
  );
}

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  return found;
}

/** Opens a pill's panel and waits for its rows to come to rest. */
async function openPanel(fixture: Fixture, name: string, rows: string[]) {
  await fixture.press(pill(fixture.page, name));
  await eventually(async () => expect(await itemNames(fixture.page)).toEqual(rows), 5_000);
  if (rows.length) await fixture.settled(items(fixture.page).last());
}

async function panelClosed(page: Page) {
  await eventually(async () => expect(await page.getByRole("menu").count()).toBe(0), 5_000);
}

/** Android's Back, as the native shells deliver it, until the open panel has closed. */
async function backUntilClosed(page: Page) {
  await eventually(async () => {
    if (await page.getByRole("menu").count())
      await page.evaluate(() =>
        window.dispatchEvent(new Event("stoa-native-back", { cancelable: true })),
      );
    await page.waitForTimeout(500);
    expect(await page.getByRole("menu").count()).toBe(0);
  }, 8_000);
}

/** The name of whatever holds keyboard focus. */
async function focused(page: Page) {
  return page.evaluate(
    () =>
      document.activeElement?.getAttribute("aria-label") ||
      document.activeElement?.textContent?.trim() ||
      null,
  );
}

/** Puts the keyboard on `target`. Where a fine pointer is, the Pane puts the cursor in its Composer
 * as it opens, and only a press or a key of the user's keeps it from doing so; a focus moved by a
 * script is neither, so the cursor lands in the Composer first, as the user sees it does. */
async function focus(fixture: Fixture, target: Locator) {
  if (!fixture.touch)
    await eventually(async () =>
      expect(
        await fixture.composer().evaluate((field) => field.contains(document.activeElement)),
      ).toBe(true),
    );
  await target.focus();
}

/** How a task's text is drawn: its ink and whether it is struck through. */
async function ink(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return { color: style.color, struck: style.textDecorationLine.includes("line-through") };
  });
}

/** How many of the elements inside `locator` are animating, as a turning ring does. */
async function animated(locator: Locator) {
  return locator.evaluate(
    (element) =>
      [...element.querySelectorAll("*")].filter((node) => node.getAnimations().length > 0).length,
  );
}

/** The still round dots inside `locator` that are drawn red, as a failed state's mark is. */
async function redDots(locator: Locator) {
  return locator.evaluate(
    (element) =>
      [...element.querySelectorAll("*")].filter((node) => {
        const found = node.getBoundingClientRect();
        const fill = getComputedStyle(node).backgroundColor.match(/\d+/g)?.map(Number) ?? [];
        const [red = 0, green = 0, blue = 0, alpha = 1] = fill;
        const moving = node.getAnimations().length > 0;
        return (
          !moving &&
          found.width > 0 &&
          found.width <= 10 &&
          Math.abs(found.width - found.height) < 0.5 &&
          alpha > 0 &&
          red > 150 &&
          red > green * 2 &&
          red > blue * 2
        );
      }).length,
  );
}

/** Whether `locator` draws a provider mark: an SVG icon beside its text. */
async function marks(locator: Locator) {
  return locator.locator("svg").count();
}

/** The horizontally scrolling element that carries `locator`: the first one around it whose
 * content is wider than its box. */
async function scrollerBox(locator: Locator) {
  return locator.evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (!["auto", "scroll"].includes(style.overflowX) || node.scrollWidth <= node.clientWidth)
        continue;
      const { left, right } = node.getBoundingClientRect();
      return {
        left,
        right,
        contentLeft: left + parseFloat(style.paddingLeft),
        contentRight: right - parseFloat(style.paddingRight),
        scrollLeft: node.scrollLeft,
      };
    }
    return null;
  });
}

/** Which edges of the pill scroller fade hidden pills out via a horizontal CSS mask. */
async function shades(locator: Locator) {
  return locator.evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (!["auto", "scroll"].includes(style.overflowX) || node.scrollWidth <= node.clientWidth)
        continue;
      const mask = style.maskImage || style.webkitMaskImage;
      if (!mask || mask === "none" || !mask.includes("gradient"))
        return { left: false, right: false };
      const leftFade = Number.parseFloat(style.getPropertyValue("--scroll-fade-left")) || 0;
      const rightFade = Number.parseFloat(style.getPropertyValue("--scroll-fade-right")) || 0;
      return { left: leftFade > 0, right: rightFade > 0 };
    }
    return { left: false, right: false };
  });
}

/** How far a pill's first drawn mark (a dot, or the ring's circle) starts from the pill's own
 * padding: the inset the eye compares with the label's trailing one. */
async function markInset(pill: Locator) {
  return pill.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const edge =
      box.left + Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.borderLeftWidth);
    const clear = "rgba(0, 0, 0, 0)";
    let left = Number.POSITIVE_INFINITY;
    for (const node of element.querySelectorAll("*")) {
      const drawn = getComputedStyle(node);
      const found = node.getBoundingClientRect();
      const painted =
        drawn.backgroundColor !== clear ||
        (Number.parseFloat(drawn.borderTopWidth) > 0 && drawn.borderTopColor !== clear);
      if (
        painted &&
        found.width > 0 &&
        found.width <= 12 &&
        Math.abs(found.width - found.height) < 0.5
      )
        left = Math.min(left, found.left);
    }
    return left - edge;
  });
}

/** Keeps the Agent Pane `width` pixels wide, as a split Tab does. */
async function narrowPane({ page }: Fixture, width: number) {
  await page.addStyleTag({
    content: `[data-agent-root] { width: ${width}px !important; max-width: ${width}px !important; }`,
  });
}

/** A finger swiping the row at `x`, `y` by `distance` pixels toward its start, as the
 * compositor scrolls a touch swipe. */
async function swipe(fixture: Fixture, x: number, y: number, distance: number) {
  await fixture.cdp.send("Input.synthesizeScrollGesture", {
    x: Math.round(x),
    y: Math.round(y),
    xDistance: -distance,
    yDistance: 0,
    gestureSourceType: "touch",
    speed: 800,
  });
}

for (const profile of selectedProfiles())
  describe(`${profile.name} composer tracks`, () => {
    const wide = profile.name !== "phone";

    test("the task pill counts the finished tasks and its panel lists every task as done, running or waiting", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await openPanel(fixture, TASKS, []);
        const panel = page.getByRole("menu");
        if (!wide) await page.getByText("작업", { exact: true }).waitFor();
        const task = (text: string) => panel.getByText(text, { exact: true });
        await task("회귀 테스트 추가").waitFor();
        const texts = await panel.evaluate((element) =>
          (element as HTMLElement).innerText.split("\n"),
        );
        expect(texts.filter(Boolean)).toEqual([
          "재현 절차 정리",
          "레이아웃 코드 분석",
          "테스트 실패 원인을 조사하는 중",
          "수정 제안 정리",
          "회귀 테스트 추가",
        ]);
        const done = await ink(task("레이아웃 코드 분석"));
        const running = await ink(task("테스트 실패 원인을 조사하는 중"));
        const waiting = await ink(task("수정 제안 정리"));
        expect([done.struck, running.struck, waiting.struck]).toEqual([true, false, false]);
        expect(running.color).not.toBe(waiting.color);
        // Tasks only report: none of them is a choice in the panel.
        expect(await items(page).count()).toBe(0);
      }));

    test("the task pill follows the agent's list as the turn goes on", () =>
      withFixture(profile, "tracks", async (fixture) => {
        const { page } = fixture;
        await pill(page, "작업 3개 중 1개 완료").waitFor();
        await fixture.press(page.getByRole("button", { name: "할 일 진행" }));
        await pill(page, "작업 3개 중 2개 완료").waitFor();
        await openPanel(fixture, "작업 3개 중 2개 완료", []);
        await page.getByRole("menu").getByText("수정 제안을 정리하는 중").waitFor();
      }));

    test("the background command pill lists Codex commands and follows them until they exit", () =>
      withFixture(profile, "background-commands", async (fixture) => {
        const { page } = fixture;
        const composer = fixture.composer();
        const two = pill(page, "백그라운드 명령 2개");
        const one = pill(page, "백그라운드 명령 1개");
        const finished = page.getByRole("button", { name: "백그라운드 명령 하나 종료" });
        const devServer = "mise exec -- bun run dev -- --host 127.0.0.1 --port 5175 --strictPort";
        const logWatch = "tail -f /fixture/logs/development.log";
        await two.waitFor();
        expect((await box(two)).y).toBeLessThan((await box(composer)).y);
        await openPanel(fixture, "백그라운드 명령 2개", []);
        if (!wide) await page.getByRole("dialog", { name: "백그라운드 명령" }).waitFor();
        const panel = page.getByRole("menu");
        await panel.getByText(devServer, { exact: true }).waitFor();
        await panel.getByText(logWatch, { exact: true }).waitFor();
        if (wide) {
          expect((await box(panel)).y).toBeLessThan((await box(two)).y);
          await page.keyboard.press("Escape");
          await panelClosed(page);
        } else await backUntilClosed(page);

        await fixture.press(finished);
        await one.waitFor();
        await openPanel(fixture, "백그라운드 명령 1개", []);
        await panel.getByText(logWatch, { exact: true }).waitFor();
        expect(await panel.getByText(devServer, { exact: true }).count()).toBe(0);
        if (wide) {
          await page.keyboard.press("Escape");
          await panelClosed(page);
        } else await backUntilClosed(page);
        const folded = await finished.evaluate((control: HTMLButtonElement) => {
          const fold = document
            .querySelector('[data-testid="composer-track-scroll"]')
            ?.closest(".layout-fold");
          if (!fold) throw new Error("Composer track fold missing");
          const before = fold.getBoundingClientRect().height;
          return new Promise<{ before: number; after: number }>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error("Composer track did not animate closed")),
              5000,
            );
            fold.addEventListener("transitionend", (event) => {
              if (
                event.target !== fold ||
                (event as TransitionEvent).propertyName !== "grid-template-rows"
              )
                return;
              clearTimeout(timeout);
              resolve({ before, after: fold.getBoundingClientRect().height });
            });
            control.click();
          });
        });
        expect(folded.before).toBeGreaterThan(0);
        expect(folded.after).toBeLessThan(1);
        await one.waitFor({ state: "detached" });
      }));

    test("stopping a background command takes it off the list and keeps the panel open", () =>
      withFixture(profile, "background-commands&stop", async (fixture) => {
        const { page } = fixture;
        await pill(page, "백그라운드 명령 2개").waitFor();
        const logWatch = "tail -f /fixture/logs/development.log";
        const devServer = "mise exec -- bun run dev -- --host 127.0.0.1 --port 5175 --strictPort";
        await openPanel(fixture, "백그라운드 명령 2개", [
          `중지: ${devServer}`,
          `중지: ${logWatch}`,
        ]);
        const stop = page.getByRole("menuitem", { name: `중지: ${devServer}`, exact: true });
        const row = await box(page.getByRole("menu").getByText(devServer, { exact: true }));
        expect((await box(stop)).x).toBeGreaterThanOrEqual(row.x + row.width);
        await fixture.press(stop);
        await stop.waitFor({ state: "detached" });
        await page.getByRole("menuitem", { name: `중지: ${logWatch}`, exact: true }).waitFor();
      }));

    test("the warning pill counts the agent's warnings, and its panel names where each comes from over the agent's words", () =>
      withFixture(profile, "warnings", async (fixture) => {
        const { page } = fixture;
        const warnings = pill(page, "경고 13개");
        await fixture.settled(warnings);
        // Beside the task pill on the same line, apart from it.
        const tasks = await box(pill(page, "작업 2개 중 1개 완료"));
        const own = await box(warnings);
        expect(own.x).toBeGreaterThanOrEqual(tasks.x + tasks.width);
        expect(Math.abs(own.y - tasks.y)).toBeLessThanOrEqual(1);
        // The usage warning is a row of the conversation as well, as in the terminal; no other
        // warning is.
        expect(await page.getByText(USAGE_WARNING, { exact: true }).count()).toBe(1);
        expect(await page.getByText(/지원하지 않는 항목/).count()).toBe(0);
        await openPanel(fixture, "경고 13개", []);
        if (!wide) await page.getByRole("dialog", { name: "경고" }).waitFor();
        const panel = page.getByRole("menu");
        await panel.getByText("MCP · slow", { exact: true }).waitFor();
        const texts = await panel.evaluate((element) =>
          (element as HTMLElement).innerText.split("\n"),
        );
        expect(texts.filter((text) => text.trim())).toEqual([
          "시작",
          "Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load.",
          "    1. /Users/me/projects/app/.codex",
          "       To load project-local config, hooks, and exec policies, add /Users/me/projects/app as a trusted project in /Users/me/.codex/config.toml.",
          "시작",
          "/Users/me/.codex/skills/broken/SKILL.md: missing field `description`",
          "지원 중단",
          "`[features].codex_hooks` is deprecated. Use `[features].hooks` instead.",
          "Enable it with `--enable hooks` or `[features].hooks` in config.toml. See https://developers.openai.com/codex/config-basic#feature-flags for details.",
          "시작",
          "Under-development features enabled: app_server_websocket_compression. Under-development features are incomplete and may behave unpredictably. To suppress this warning, set `suppress_unstable_features_warning = true` in /Users/me/.codex/config.toml.",
          "MCP · docs",
          "MCP client for `docs` failed to start: MCP startup failed: No such file or directory (os error 2)",
          "MCP · tracker",
          "The `tracker` MCP server is not logged in. Run `codex mcp login tracker`.",
          "로그인이 필요합니다.",
          "MCP · slow",
          "MCP 시작이 중단되어 이 서버는 초기화되지 않았습니다.",
          "경고",
          USAGE_WARNING,
          "경고",
          "Automatic approval review denied the requested action.",
          "경고",
          "이 요청에는 추가 안전 검사가 필요해 일부 도구 호출이 더 오래 걸릴 수 있습니다",
          "경고",
          "대화에 사이버 보안 위험 가능성이 여러 번 표시되었습니다. 추가 안전 검사가 켜져 있어 응답이 더 오래 걸릴 수 있습니다. 보안 작업 승인을 받으려면 Trusted Access for Cyber 프로그램에 참여하세요: https://chatgpt.com/cyber",
          "경고",
          "SKILL.md 파일이 올바르지 않아 스킬 1개를 불러오지 않았습니다.",
          "경고",
          "/Users/me/projects/app/.codex/skills/release/SKILL.md: invalid YAML",
        ]);
        // Each row keeps its height when the rows outgrow the panel, which scrolls to the last. Both
        // rows are measured at once, as the panel may still be scrolling.
        const [skill, deprecation] = await panel.evaluate((element) =>
          ["/Users/me/.codex/skills/broken/SKILL.md: missing field `description`", "지원 중단"].map(
            (text) => {
              const node = [...element.querySelectorAll("*")].find(
                (candidate) => candidate.children.length === 0 && candidate.textContent === text,
              );
              if (!node) throw new Error(`Missing row ${text}`);
              const { y, height } = node.getBoundingClientRect();
              return { y, height };
            },
          ),
        );
        if (!skill || !deprecation) throw new Error("Missing warning rows");
        expect(deprecation.y).toBeGreaterThanOrEqual(skill.y + skill.height);
        const last = panel.getByText(
          "/Users/me/projects/app/.codex/skills/release/SKILL.md: invalid YAML",
        );
        await last.scrollIntoViewIfNeeded();
        const viewport = page.viewportSize();
        if (!viewport) throw new Error("no viewport");
        await eventually(async () => {
          const shown = await box(last);
          expect(shown.y + shown.height).toBeLessThanOrEqual(viewport.height);
        }, 5_000);
        // The panel only reports.
        expect(await items(page).count()).toBe(0);
      }));

    test("the subagent pill counts what is running and what failed, each with its mark", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        const subagents = pill(page, SUBAGENTS);
        await subagents.waitFor();
        expect(await subagents.innerText()).toMatch(/1개 실패\s*2개 실행 중/);
        // The running segment turns the shared ring; the failed one is a still danger dot.
        expect(await animated(subagents)).toBe(1);
        expect(await redDots(subagents)).toBe(1);
        await pill(page, TASKS).waitFor();
        expect(await animated(pill(page, TASKS))).toBe(0);
      }));

    test("a pill's first mark, a dot or the running ring, starts on the pill's own padding", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        // The failed dot leads the fan-out's pill; the running ring leads the tracks state's.
        await pill(page, SUBAGENTS).waitFor();
        expect(Math.abs(await markInset(pill(page, SUBAGENTS)))).toBeLessThanOrEqual(0.5);
        await fixture.goto("tracks");
        await pill(page, "1개 실행 중").waitFor();
        expect(Math.abs(await markInset(pill(page, "1개 실행 중")))).toBeLessThanOrEqual(0.5);
      }));

    test("the subagent panel lists each subagent with its provider mark, task, state and facts", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await openPanel(fixture, SUBAGENTS, SUBAGENT_ROWS);
        if (!wide) await page.getByText("하위 에이전트", { exact: true }).waitFor();
        const row = (name: string) => page.getByRole("menuitem", { name });
        for (const name of SUBAGENT_ROWS.slice(1))
          expect(await marks(row(name))).toBeGreaterThan(0);
        for (const name of ["레이아웃 전환 코드 찾기", "실패한 테스트 다시 실행"])
          await row(name).getByRole("progressbar", { name: RUNNING }).waitFor();
        for (const name of ["키보드 레이아웃 분석", "빌드 로그 정리", "오래된 설정 찾기"])
          expect(await row(name).getByRole("progressbar").count()).toBe(0);
        await row("레이아웃 전환 코드 찾기").getByText("Sonnet 5 · 도구 12회").waitFor();
        await row("실패한 테스트 다시 실행").getByText("Opus 5.5 · 도구 4회").waitFor();
        await row("빌드 로그 정리").getByText("general-purpose").waitFor();
        await row("오래된 설정 찾기").getByText("Explore", { exact: true }).waitFor();
        expect(await row("키보드 레이아웃 분석").innerText()).toBe("키보드 레이아웃 분석");
        // The bulk action sits above the list, divided from it.
        expect(await page.getByRole("menu").getByRole("separator").count()).toBe(1);
        expect(await row(ARCHIVE_FINISHED).locator("svg").count()).toBe(1);
      }));

    test("the subagent track follows a subagent finishing", () =>
      withFixture(profile, "tracks", async (fixture) => {
        const { page } = fixture;
        await pill(page, "1개 실행 중").waitFor();
        await fixture.press(page.getByRole("button", { name: "하위 에이전트 완료" }));
        const done = pill(page, "하위 에이전트 2개");
        await done.waitFor();
        expect(await animated(done)).toBe(0);
        await openPanel(fixture, "하위 에이전트 2개", [
          ARCHIVE_FINISHED,
          "키보드 레이아웃 분석",
          "테스트 실패 원인 조사",
        ]);
        expect(await page.getByRole("menu").getByRole("progressbar").count()).toBe(0);
      }));

    test("archiving the finished subagents keeps the running ones and the panel open", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await openPanel(fixture, SUBAGENTS, SUBAGENT_ROWS);
        const before = (await fixture.requests()).length;
        await fixture.pressSettled(page.getByRole("menuitem", { name: ARCHIVE_FINISHED }));
        await eventually(async () =>
          expect(await itemNames(page)).toEqual([
            "레이아웃 전환 코드 찾기",
            "실패한 테스트 다시 실행",
          ]),
        );
        expect(await page.getByRole("menu").getByRole("separator").count()).toBe(0);
        await backUntilClosed(page);
        await pill(page, "2개 실행 중").waitFor();
        // A provider's subagents leave the track only: nothing is archived on the Host.
        const sent = (await fixture.requests()).slice(before);
        expect(sent.filter((request) => /archive/i.test(String(request.type)))).toEqual([]);
      }));

    test("a subagent row opens that subagent's conversation and closes the panel", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await openPanel(fixture, SUBAGENTS, SUBAGENT_ROWS);
        await fixture.pressSettled(page.getByRole("menuitem", { name: "레이아웃 전환 코드 찾기" }));
        const open = await fixture.request((request) => request.type === "openSubagent");
        expect(open.subagentId).toBe("fixture-subagent-layout");
        await panelClosed(page);
      }));

    test("Back closes an open track panel and leaves the turn running", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await openPanel(fixture, SUBAGENTS, SUBAGENT_ROWS);
        await backUntilClosed(page);
        await page.getByRole("button", { name: "에이전트 중단" }).waitFor();
        expect(await fixture.protocol("cancel_agent_request")).toEqual([]);
      }));

    if (wide) {
      test("a track panel opens above its pill, from the pill's start", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          await openPanel(fixture, SUBAGENTS, SUBAGENT_ROWS);
          const trigger = await box(pill(page, SUBAGENTS));
          const menu = await box(page.getByRole("menu"));
          expect(menu.y + menu.height).toBeLessThanOrEqual(trigger.y);
          expect(Math.abs(menu.x - trigger.x)).toBeLessThanOrEqual(8);
          expect(await pill(page, SUBAGENTS).getAttribute("aria-expanded")).toBe("true");
        }));

      test("the keyboard opens a pill's panel, moves through its rows, closes it and chooses a row", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          const subagents = pill(page, SUBAGENTS);
          await focus(fixture, subagents);
          await page.keyboard.press("Enter");
          await eventually(async () => expect(await focused(page)).toBe(ARCHIVE_FINISHED));
          await page.keyboard.press("ArrowDown");
          await eventually(async () => expect(await focused(page)).toBe("키보드 레이아웃 분석"));
          await page.keyboard.press("Escape");
          await panelClosed(page);
          await eventually(async () => expect(await focused(page)).toBe(SUBAGENTS));
          // Escape closed the panel only; the turn runs on.
          expect(await fixture.protocol("cancel_agent_request")).toEqual([]);
          await page.keyboard.press(" ");
          await eventually(async () => expect(await focused(page)).toBe(ARCHIVE_FINISHED));
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("ArrowDown");
          await eventually(async () => expect(await focused(page)).toBe("레이아웃 전환 코드 찾기"));
          await page.keyboard.press("Enter");
          const open = await fixture.request((request) => request.type === "openSubagent");
          expect(open.subagentId).toBe("fixture-subagent-layout");
          await panelClosed(page);
        }));

      test("Escape closes the task panel and gives the focus back to its pill", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          const tasks = pill(page, TASKS);
          await focus(fixture, tasks);
          await page.keyboard.press("Enter");
          await page.getByRole("menu").getByText("회귀 테스트 추가").waitFor();
          await page.keyboard.press("Escape");
          await panelClosed(page);
          await eventually(async () => expect(await focused(page)).toBe(TASKS));
        }));
    } else
      test("the task panel opens as a sheet titled 작업 that Back closes", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          await openPanel(fixture, TASKS, []);
          const title = await box(page.getByText("작업", { exact: true }));
          const task = await box(page.getByRole("menu").getByText("재현 절차 정리"));
          expect(title.y + title.height).toBeLessThanOrEqual(task.y);
          expect((await box(page.getByRole("menu"))).width).toBeGreaterThanOrEqual(
            profile.width - 16,
          );
          await backUntilClosed(page);
        }));

    test("pills that overflow a narrow Pane scroll inside it under fading edges", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        await narrowPane(fixture, 240);
        const tasks = pill(page, TASKS);
        const subagents = pill(page, SUBAGENTS);
        await subagents.waitFor();
        await fixture.settled(tasks);
        const pane = await box(page.locator("[data-agent-root]").first());
        const scroller = await eventually(async () => {
          const found = await scrollerBox(subagents);
          if (!found) throw new Error("The pills do not overflow");
          return found;
        });
        expect(scroller.right).toBeLessThanOrEqual(pane.x + pane.width);
        expect(scroller.left).toBeGreaterThanOrEqual(pane.x);
        // The row scrolls itself; a press reaches it to drag it.
        expect(
          await subagents.evaluate((element) => {
            for (let node = element.parentElement; node; node = node.parentElement)
              if (node.scrollWidth > node.clientWidth) return getComputedStyle(node).pointerEvents;
            return null;
          }),
        ).toBe("auto");
        const row = await box(tasks);
        const band = {
          left: scroller.contentLeft,
          right: scroller.contentRight,
          top: row.y,
          bottom: row.y + row.height,
        };
        await eventually(async () =>
          expect(await shades(subagents)).toEqual({ left: false, right: true }),
        );
        // The edge mask takes no presses: one over the faded edge reaches the pill underneath.
        const under = { x: band.right - 6, y: row.y + row.height / 2 };
        expect(
          await page.evaluate(
            ({ x, y }) =>
              document
                .elementFromPoint(x, y)
                ?.closest("button, [role='button']")
                ?.getAttribute("aria-label") ?? null,
            under,
          ),
        ).toBe(SUBAGENTS);
        if (fixture.touch) {
          await swipe(fixture, (scroller.left + scroller.right) / 2, row.y + row.height / 2, 150);
        } else await subagents.scrollIntoViewIfNeeded();
        await eventually(async () => {
          expect((await scrollerBox(subagents))?.scrollLeft ?? 0).toBeGreaterThan(0);
          expect(await shades(subagents)).toEqual({ left: true, right: false });
        });
      }));

    test("the space beside the pills lets presses reach the scrollable conversation", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        const subagents = pill(page, SUBAGENTS);
        await subagents.waitFor();
        await fixture.settled(subagents);
        const found = await box(subagents);
        const pane = await box(page.locator("[data-agent-root]").first());
        const x = Math.min(found.x + found.width + 60, pane.x + pane.width - 24);
        expect(x).toBeGreaterThan(found.x + found.width);
        const message = page.getByText("키보드 문제를 여러 에이전트에게 나눠 맡겨 주세요.");
        const inConversation = await message.evaluate(
          (element, { x, y }) => {
            let list: Element | null = element.parentElement;
            while (list && !/auto|scroll/.test(getComputedStyle(list).overflowY))
              list = list.parentElement;
            const hit = document.elementFromPoint(x, y);
            return Boolean(list && hit && list.contains(hit));
          },
          { x, y: found.y + found.height / 2 },
        );
        expect(inConversation).toBe(true);
      }));
  });
