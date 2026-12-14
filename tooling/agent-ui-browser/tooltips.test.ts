import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const ATTACH = "첨부 추가";
const MODEL = "모델 선택 · GPT-5.4";
const THINKING = "추론 강도 · 낮음";
const MODE = "권한 모드 · Default";

/** The tooltip on screen, which names or explains the control under the pointer or in focus. */
const tooltip = (page: Page) => page.getByRole("tooltip");

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  return found;
}

/**
 * Points at `control` once it is at rest, as the conversation may still settle its scroll, and
 * waits for its tooltip to read `text` and come to rest beside it.
 */
async function pointAt(fixture: Fixture, control: Locator, text: string | RegExp) {
  const { page } = fixture;
  await fixture.settled(control);
  await control.hover();
  await eventually(async () => expect(await tooltip(page).textContent()).toMatch(text), 3_000);
  await fixture.settled(tooltip(page));
}

/** Records every tooltip that appears from now on, however briefly. */
async function watchTooltips(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { tooltipsSeen: string[] }).tooltipsSeen = seen;
    new MutationObserver(() => {
      for (const element of document.querySelectorAll('[role="tooltip"]'))
        seen.push(element.textContent ?? "");
    }).observe(document.body, { subtree: true, childList: true });
  });
  return () => page.evaluate(() => (window as unknown as { tooltipsSeen: string[] }).tooltipsSeen);
}

/** Presses `control` as the profile's user does and lets what it opens settle. */
async function pressAndSettle(fixture: Fixture, control: Locator) {
  await fixture.press(control);
  await fixture.page.waitForTimeout(1_000);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} tooltips`, () => {
    if (profile.name === "desktop") {
      test("composer controls name their action in a tooltip above them while pointed at", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          for (const [name, text] of [
            [ATTACH, "첨부 추가"],
            [MODEL, "모델 변경"],
            [THINKING, "사고 모드"],
            [MODE, /^모드 변경/],
          ] as const) {
            const control = page.getByRole("button", { name, exact: true });
            await pointAt(fixture, control, text);
            const tip = await box(tooltip(page));
            const trigger = await box(control);
            expect(tip.y + tip.height).toBeLessThanOrEqual(trigger.y);
            const middle = tip.x + tip.width / 2;
            expect(Math.abs(middle - (trigger.x + trigger.width / 2))).toBeLessThan(2);
            await page.mouse.move(0, profile.height / 2);
            await tooltip(page).waitFor({ state: "detached" });
          }
        }));

      test("the mode and stop tooltips show their action names", () =>
        withFixture(profile, "running", async (fixture) => {
          const { page } = fixture;
          await pointAt(
            fixture,
            page.getByRole("button", { name: MODE, exact: true }),
            /^모드 변경/,
          );
          expect(await tooltip(page).textContent()).toBe("모드 변경");
          await pointAt(
            fixture,
            page.getByRole("button", { name: "에이전트 중단" }),
            /^에이전트 중단/,
          );
          expect(await tooltip(page).textContent()).toBe("에이전트 중단");
        }));

      test("pressing a control closes its tooltip", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          const attach = page.getByRole("button", { name: ATTACH, exact: true });
          await pointAt(fixture, attach, "첨부 추가");
          await attach.click();
          await page.getByRole("menuitem", { name: "파일 업로드" }).waitFor();
          await tooltip(page).waitFor({ state: "detached" });
        }));

      test("message actions name themselves in a tooltip above them", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          for (const [line, name] of [
            ["테스트를 돌리고 재시도 횟수를 5로 올려 주세요.", "이 메시지 시점으로 되돌리기"],
            ["의 재시도 횟수를 5로 올렸습니다.", "이 대화에서 분기"],
          ] as const) {
            await page.getByText(line).hover();
            const control = page.getByRole("button", { name }).first();
            await pointAt(fixture, control, name);
            const tip = await box(tooltip(page));
            expect(tip.y + tip.height).toBeLessThanOrEqual((await box(control)).y);
            await page.mouse.move(0, profile.height / 2);
            await tooltip(page).waitFor({ state: "detached" });
          }
        }));

      test("a file link in an answer shows its path in a tooltip above it", () =>
        withFixture(profile, "markdown", async (fixture) => {
          const { page } = fixture;
          // The diagram below draws late and moves the conversation, which keeps its end in view.
          await page.getByRole("img", { name: "다이어그램", exact: true }).waitFor();
          const link = page.getByRole("link", { name: "한글 파일" });
          await pointAt(fixture, link, "docs/한글 보고서.md");
          const tip = await box(tooltip(page));
          const anchor = await box(link);
          expect(tip.y + tip.height).toBeLessThanOrEqual(anchor.y);
          expect(Math.abs(tip.x - anchor.x)).toBeLessThan(2);
          // A web link has no path to show.
          await page.mouse.move(0, profile.height / 2);
          await tooltip(page).waitFor({ state: "detached" });
          await page.getByRole("link", { name: "https://example.com/docs" }).hover();
          await page.waitForTimeout(1_000);
          expect(await tooltip(page).count()).toBe(0);
        }));

      test("file explorer actions name themselves in a tooltip below them", () =>
        withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            for (const name of ["새 파일", "새 폴더", "숨겨진 파일 숨기기", "파일 새로고침"]) {
              const control = page.getByRole("button", { name, exact: true });
              await pointAt(fixture, control, name);
              const tip = await box(tooltip(page));
              const trigger = await box(control);
              expect(tip.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
              await page.mouse.move(0, profile.height / 2);
              await tooltip(page).waitFor({ state: "detached" });
            }
          },
          { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
        ));
    }

    if (profile.name !== "phone")
      test("keyboard focus on a composer control shows its tooltip until focus moves on", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          for (const text of ["첨부 추가", "모델 변경", "사고 모드", /^모드 변경/]) {
            await page.keyboard.press("Tab");
            await eventually(async () => expect(await tooltip(page).textContent()).toMatch(text));
            expect(await tooltip(page).count()).toBe(1);
          }
        }));

    if (profile.name === "tablet")
      test("a tap on a control leaves no tooltip behind", async () => {
        await withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          for (const name of [ATTACH, MODEL, THINKING, MODE]) {
            await pressAndSettle(fixture, page.getByRole("button", { name, exact: true }));
            expect(await tooltip(page).count()).toBe(0);
            await page.keyboard.press("Escape");
            await page.waitForTimeout(300);
          }
        });
        await withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            await pressAndSettle(fixture, page.getByRole("button", { name: "파일 새로고침" }));
            expect(await tooltip(page).count()).toBe(0);
          },
          { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
        );
      });

    if (profile.name === "phone")
      test("a tap on a control never shows a tooltip", async () => {
        for (const name of [ATTACH, MODEL])
          await withFixture(profile, "tools", async (fixture) => {
            const { page } = fixture;
            const seen = await watchTooltips(page);
            await pressAndSettle(fixture, page.getByRole("button", { name, exact: true }));
            expect(await seen()).toEqual([]);
          });
      });
  });
