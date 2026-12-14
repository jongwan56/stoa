import { expect, test } from "bun:test";
import { chromium, type Locator, type Page, webkit } from "playwright-core";
import { BROWSER_LOCALE } from "../browser-text";
import { selectedProfiles, suiteBase } from "./harness";

const browserType = process.env.STOA_FOCUS_HALO_WEBKIT === "1" ? webkit : chromium;
// Safari's alternate Tab key traverses buttons as well as text fields and lists.
const tabKey = browserType === webkit ? "Alt+Tab" : "Tab";

async function withPage(
  path: string,
  width: number,
  touch: boolean,
  check: (page: Page) => Promise<void>,
) {
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage({
      locale: BROWSER_LOCALE,
      viewport: { width, height: 844 },
      isMobile: touch,
      hasTouch: touch,
      reducedMotion: "reduce",
    });
    await page.goto(new URL(path, suiteBase()).href);
    await check(page);
  } finally {
    await browser.close();
  }
}

/** Start just ahead of the row so ordinary Tab presses reveal its controls, including scrolled items. */
async function checkRow(page: Page, row: Locator, clips: "overflowing" | "any") {
  const buttons = row.locator("button:visible:enabled");
  await buttons.first().waitFor();
  await row.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        const wait = () => {
          const fold = element.closest(".layout-fold");
          if (element.closest("[data-starting-style]") || (fold && fold.clientHeight === 0)) {
            requestAnimationFrame(wait);
            return;
          }
          resolve();
        };
        wait();
      }),
  );
  if (clips === "overflowing") {
    expect(await row.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  }
  const count = await buttons.count();
  await row.evaluate((element) => {
    const start = document.createElement("span");
    start.tabIndex = 0;
    start.addEventListener("blur", () => start.remove(), { once: true });
    element.before(start);
    start.focus({ preventScroll: true });
  });

  for (let i = 0; i < count; i += 1) {
    await page.keyboard.press(tabKey);
    const result = await buttons.nth(i).evaluate(async (button) => {
      getComputedStyle(button).boxShadow;
      await Promise.all(button.getAnimations().map((animation) => animation.finished));
      const { top, right, bottom, left } = button.getBoundingClientRect();
      const shadow = getComputedStyle(button).boxShadow;
      const ring = shadow.split(/,(?![^()]*\))/).filter((part) => !part.includes("inset"));
      const outset = Math.max(
        0,
        ...ring.map((part) => Number(part.match(/\b0px 0px 0px ([\d.]+)px/)?.[1] ?? 0)),
      );
      const cuts: string[] = [];
      const slack = 0.5;
      for (let ancestor = button.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const box = ancestor.getBoundingClientRect();
        const x = box.left + ancestor.clientLeft;
        const y = box.top + ancestor.clientTop;
        if (
          (style.overflowX !== "visible" &&
            (left - outset < x - slack || right + outset > x + ancestor.clientWidth + slack)) ||
          (style.overflowY !== "visible" &&
            (top - outset < y - slack || bottom + outset > y + ancestor.clientHeight + slack))
        )
          cuts.push(
            JSON.stringify({
              ancestor: ancestor.dataset.testid ?? ancestor.className,
              button: { top, right, bottom, left },
              clip: { x, y, width: ancestor.clientWidth, height: ancestor.clientHeight },
              scroll: { left: ancestor.scrollLeft, width: ancestor.scrollWidth },
            }),
          );
      }
      return {
        focused: button === document.activeElement && button.matches(":focus-visible"),
        name: button.getAttribute("aria-label") ?? button.textContent,
        tab: button.getAttribute("role") === "tab",
        shadow,
        outset,
        cuts,
      };
    });
    expect(result, JSON.stringify(result)).toMatchObject({ focused: true, cuts: [] });
    if (!result.tab) expect(result.outset, result.shadow).toBeGreaterThan(0);
  }
}

for (const profile of selectedProfiles()) {
  test(`${profile.name} Composer toolbar keeps its controls' keyboard focus halos in view`, () =>
    withPage("/?agentFixtures=stoa&state=claude", profile.width, profile.touch, async (page) => {
      await checkRow(page, page.getByTestId("agent-controls-toolbar"), "any");
    }));
}

test("the Composer track keeps each keyboard focus halo in view as it scrolls", () =>
  withPage("/?agentFixtures=stoa&state=tracks-many", 320, true, async (page) => {
    await checkRow(page, page.getByTestId("composer-track-scroll"), "overflowing");
  }));

test("the fixture's horizontal controls keep their keyboard focus halos in view", () =>
  withPage("/?agentFixtures=stoa&state=claude", 390, true, async (page) => {
    const controls = page.getByRole("combobox", { name: "Fixture 상태" }).locator("..");
    await checkRow(page, controls, "overflowing");
  }));

test("the Tab strip keeps each keyboard focus halo in view as it scrolls", () =>
  withPage("/?navigationFixtures=daemons", 1024, false, async (page) => {
    const list = page.getByRole("tablist", { name: "열린 탭" }).locator("..");
    await checkRow(page, list, "overflowing");
    await checkRow(page, list.locator(".."), "any");
  }));

test("touch selection and dismissal leave the Composer's model trigger unfocused", () =>
  withPage("/?agentFixtures=stoa&state=claude", 390, true, async (page) => {
    const model = page.getByRole("button", { name: /^모델 선택 · Opus/ }).first();
    await model.tap();
    const sheet = page.getByRole("dialog", { name: "모델 선택" });
    await sheet.getByRole("button", { name: /^권한 모드 · / }).tap();
    await page.getByRole("option", { name: "권한 확인 건너뛰기" }).tap();
    const selected = sheet.getByRole("button", { name: /^권한 모드 · 권한 확인 건너뛰기/ });
    await selected.waitFor();
    await sheet.getByRole("button", { name: "닫기", exact: true }).tap();
    await sheet.waitFor({ state: "detached" });
    expect(await model.evaluate((button) => document.activeElement === button)).toBe(false);
  }));
