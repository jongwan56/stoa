import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const ATTACH = "첨부 추가";
const ATTACH_ITEMS = ["이미지 추가", "파일 업로드"];
const FILE_ITEMS = [
  "새 파일",
  "새 폴더",
  "옆 패널에서 열기",
  "경로 복사",
  "상대 경로 복사",
  "다운로드",
  "이름 바꾸기",
  "복제",
  "삭제",
];
const SUBAGENT_ROWS = [
  "작업이 끝난 하위 에이전트 보관",
  "키보드 레이아웃 분석",
  "테스트 실패 원인 조사",
];
const METER = /^컨텍스트 용량/;
const DETAILS = "컨텍스트 윈도우";

const items = (page: Page) => page.getByRole("menuitem");

/** The names of the open menu's items, in order. */
async function itemNames(page: Page) {
  return items(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("aria-label") || element.textContent?.trim()),
  );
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

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  return found;
}

/** The box around every item of the open menu. */
async function menuBox(page: Page) {
  const boxes = await items(page).evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
  );
  if (!boxes.length) throw new Error("No menu is open");
  const left = Math.min(...boxes.map((found) => found.left));
  const top = Math.min(...boxes.map((found) => found.top));
  const right = Math.max(...boxes.map((found) => found.right));
  const bottom = Math.max(...boxes.map((found) => found.bottom));
  return { left, top, right, bottom };
}

/** Waits for the open menu's items to read `names` and come to rest on screen. */
async function menuOpen(fixture: Fixture, names: string[]) {
  await eventually(async () => {
    expect(await itemNames(fixture.page)).toEqual(names);
    expect((await menuBox(fixture.page)).top).toBeGreaterThanOrEqual(0);
  }, 5_000);
  await fixture.settled(items(fixture.page).last());
}

async function menuClosed(page: Page) {
  await eventually(async () => expect(await items(page).count()).toBe(0), 5_000);
}

/** Android's Back, as the native shells deliver it to the Web, until the open sheet has closed:
 * a sheet still settling may let a Back pass. */
async function backUntilClosed(page: Page) {
  await eventually(async () => {
    if (await items(page).count())
      await page.evaluate(() =>
        window.dispatchEvent(new Event("stoa-native-back", { cancelable: true })),
      );
    await page.waitForTimeout(500);
    expect(await items(page).count()).toBe(0);
  }, 8_000);
}

/** Shows a sent message's or answer's actions as their user reaches them. */
async function reach(fixture: Fixture, text: string) {
  const line = fixture.page.getByText(text);
  await line.waitFor();
  if (!fixture.touch) await line.hover();
}

/** Opens a file row's context menu with a secondary click at `x`, `y` inside the row. */
async function rightClick(page: Page, row: Locator) {
  const found = await box(row);
  const point = { x: found.x + 10, y: found.y + found.height / 2 };
  await page.mouse.click(point.x, point.y, { button: "right" });
  return point;
}

const filesReady = { ready: ({ page }: Fixture) => page.getByText("sample.md", { exact: true }) };

for (const profile of selectedProfiles())
  describe(`${profile.name} menus`, () => {
    const wide = profile.name !== "phone";

    if (wide) {
      test("the attachment menu opens above its button with the first item focused", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const attach = page.getByRole("button", { name: ATTACH, exact: true });
          await fixture.press(attach);
          await menuOpen(fixture, ATTACH_ITEMS);
          const menu = await menuBox(page);
          const button = await box(attach);
          expect(menu.bottom).toBeLessThanOrEqual(button.y);
          expect(Math.abs(menu.left - button.x)).toBeLessThanOrEqual(8);
          await eventually(async () => expect(await focused(page)).toBe("이미지 추가"));
        }));

      test("arrow, Home and End keys walk the menu and wrap at its ends", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          await eventually(async () => expect(await focused(page)).toBe("이미지 추가"));
          for (const [key, name] of [
            ["ArrowDown", "파일 업로드"],
            ["ArrowDown", "이미지 추가"],
            ["ArrowUp", "파일 업로드"],
            ["Home", "이미지 추가"],
            ["End", "파일 업로드"],
          ] as const) {
            await page.keyboard.press(key);
            await eventually(async () => expect(await focused(page)).toBe(name), 1_000);
          }
        }));

      test("Escape closes the menu and returns focus to its button", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          await page.keyboard.press("Escape");
          await menuClosed(page);
          await eventually(async () => expect(await focused(page)).toBe(ATTACH));
        }));

      test("Enter chooses the focused item and closes the menu", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          await eventually(async () => expect(await focused(page)).toBe("이미지 추가"));
          await page.keyboard.press("End");
          const chooser = await fixture.fileChooser(() => page.keyboard.press("Enter"));
          expect(chooser.isMultiple()).toBe(true);
          await menuClosed(page);
        }));

      test("pressing outside closes the menu without reaching what is under it", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          const field = await box(fixture.composer());
          const point = { x: field.x + field.width - 40, y: field.y + field.height / 2 };
          if (fixture.touch) await page.touchscreen.tap(point.x, point.y);
          else await page.mouse.click(point.x, point.y);
          await menuClosed(page);
          await page.waitForTimeout(300);
          expect(
            await fixture.composer().evaluate((element) => element === document.activeElement),
          ).toBe(false);
        }));

      test("a file row's context menu opens at the pointer with the row's actions", () =>
        withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            const point = await rightClick(page, page.getByText("sample.md", { exact: true }));
            await menuOpen(fixture, FILE_ITEMS);
            const menu = await menuBox(page);
            expect(menu.left - point.x).toBeGreaterThanOrEqual(0);
            expect(menu.left - point.x).toBeLessThanOrEqual(8);
            expect(menu.top - point.y).toBeGreaterThanOrEqual(0);
            expect(menu.top - point.y).toBeLessThanOrEqual(12);
            await eventually(async () => expect(await focused(page)).toBe("새 파일"));
            await page.keyboard.press("Escape");
            await menuClosed(page);
          },
          filesReady,
        ));

      test("the explorer's empty area offers new files and folders", () =>
        withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            const last = await box(page.getByText("sample.md", { exact: true }));
            await page.mouse.click(last.x + 40, last.y + 120, { button: "right" });
            await menuOpen(fixture, ["새 파일", "새 폴더"]);
          },
          filesReady,
        ));

      test("a track pill opens its panel above it", () =>
        withFixture(profile, "tracks", async (fixture) => {
          const { page } = fixture;
          const pill = page.getByRole("button", { name: "1개 실행 중" });
          await fixture.press(pill);
          await menuOpen(fixture, SUBAGENT_ROWS);
          const panel = await menuBox(page);
          const trigger = await box(pill);
          expect(panel.bottom).toBeLessThanOrEqual(trigger.y);
          expect(Math.abs(panel.left - trigger.x)).toBeLessThanOrEqual(8);
          await page.keyboard.press("Escape");
          await menuClosed(page);
          await fixture.press(page.getByRole("button", { name: "작업 3개 중 1개 완료" }));
          await page.getByText("테스트 실패 원인을 조사하는 중").waitFor();
          expect(await items(page).count()).toBe(0);
        }));
    } else {
      test("the attachment menu opens as a sheet across the screen, titled by its button", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          const menu = await menuBox(page);
          expect(menu.right - menu.left).toBeGreaterThanOrEqual(profile.width - 16);
          const title = await box(page.getByText(ATTACH, { exact: true }));
          expect(title.y + title.height).toBeLessThanOrEqual(menu.top);
          const chooser = await fixture.fileChooser(() =>
            fixture.pressSettled(page.getByRole("menuitem", { name: "파일 업로드" })),
          );
          expect(chooser.isMultiple()).toBe(true);
          await menuClosed(page);
        }));

      test("Back closes an open sheet", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
          await menuOpen(fixture, ATTACH_ITEMS);
          await backUntilClosed(page);
        }));

      test("a file row's context menu opens as a sheet across the screen", () =>
        withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            await rightClick(page, page.getByText("sample.md", { exact: true }));
            await menuOpen(fixture, FILE_ITEMS);
            const menu = await menuBox(page);
            expect(menu.right - menu.left).toBeGreaterThanOrEqual(profile.width - 16);
            await backUntilClosed(page);
          },
          filesReady,
        ));

      test("a track pill opens its panel as a sheet titled by its tracker", () =>
        withFixture(profile, "tracks", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "1개 실행 중" }));
          await menuOpen(fixture, SUBAGENT_ROWS);
          const panel = await menuBox(page);
          expect(panel.right - panel.left).toBeGreaterThanOrEqual(profile.width - 16);
          const title = await box(page.getByText("하위 에이전트", { exact: true }));
          expect(title.y + title.height).toBeLessThanOrEqual(panel.top);
          await backUntilClosed(page);
        }));
    }

    test("the attachment menu offers no issue or pull request search", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: ATTACH, exact: true }));
        await menuOpen(fixture, ATTACH_ITEMS);
        expect(await page.getByRole("menuitem", { name: /이슈|PR/ }).count()).toBe(0);
      }));

    test("the rewind menu opens below its button, warns, and offers the rewinds", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "테스트를 돌리고 재시도 횟수를 5로 올려 주세요.");
        const rewind = page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" });
        await fixture.press(rewind);
        await menuOpen(fixture, ["대화 되감기"]);
        const warning = await box(page.getByText("되돌린 이후의 상태는 복구할 수 없습니다"));
        const menu = await menuBox(page);
        const button = await box(rewind);
        expect(warning.y).toBeGreaterThanOrEqual(button.y + button.height);
        expect(warning.y + warning.height).toBeLessThanOrEqual(menu.top);
        expect(Math.abs(menu.right - (button.x + button.width))).toBeLessThanOrEqual(8);
        await eventually(async () => expect(await focused(page)).toBe("대화 되감기"));
      }));

    test("the fork menu opens below its button with both forks", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "의 재시도 횟수를 5로 올렸습니다.");
        const fork = page.getByRole("button", { name: "이 대화에서 분기" });
        await fixture.press(fork);
        await menuOpen(fixture, [
          "이 지점에서 새 패널로 분기",
          "이 지점에서 새 워크스페이스로 분기",
        ]);
        const menu = await menuBox(page);
        const button = await box(fork);
        expect(menu.top).toBeGreaterThanOrEqual(button.y + button.height);
        expect(Math.abs(menu.left - button.x)).toBeLessThanOrEqual(8);
      }));

    // Compact screens show only the focused Pane, so an unfocused Pane is pressed on wide ones.
    if (profile.name !== "phone")
      for (const [trigger, line, names] of [
        [
          "이 대화에서 분기",
          "의 재시도 횟수를 5로 올렸습니다.",
          ["이 지점에서 새 패널로 분기", "이 지점에서 새 워크스페이스로 분기"],
        ],
        [
          "이 메시지 시점으로 되돌리기",
          "테스트를 돌리고 재시도 횟수를 5로 올려 주세요.",
          ["대화 되감기"],
        ],
      ] as const)
        test(`in an unfocused Pane, the first press on ${trigger} opens its menu and it stays open`, () =>
          withFixture(profile, "tools&unfocused", async (fixture) => {
            const { page } = fixture;
            await reach(fixture, line);
            await fixture.press(page.getByRole("button", { name: trigger }));
            await menuOpen(fixture, [...names]);
            // The Pane takes focus with the press; its composer must not take the menu's focus.
            await page.waitForTimeout(1_000);
            expect(await itemNames(page)).toEqual([...names]);
            await eventually(async () =>
              expect<readonly (string | null)[]>(names).toContain(await focused(page)),
            );
          }));

    test("a settings choice opens below its button with the current choice checked", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const { page } = fixture;
          const choice = page.getByRole("button", { name: /^채팅 표시: / });
          const current = (await choice.getAttribute("aria-label"))?.replace("채팅 표시: ", "");
          await fixture.press(choice);
          await menuOpen(fixture, ["전체", "도구 호출 접기", "턴 접기"]);
          for (const name of ["전체", "도구 호출 접기", "턴 접기"])
            expect(await page.getByRole("menuitem", { name }).getAttribute("aria-checked")).toBe(
              String(name === current),
            );
          const menu = await menuBox(page);
          const button = await box(choice);
          // The choice takes a touch-sized target where the screen is touched.
          expect(button.height).toBe(fixture.touch ? 44 : 32);
          expect(menu.top).toBeGreaterThanOrEqual(button.y + button.height);
          if (profile.width < 480) {
            const label = await box(page.getByText("채팅 표시", { exact: true }));
            expect(button.x).toBeGreaterThan(label.x);
            expect(button.y).toBeLessThan(label.y + label.height);
          }
          expect(Math.abs(menu.right - (button.x + button.width))).toBeLessThanOrEqual(8);
          const next = current === "전체" ? "턴 접기" : "전체";
          await fixture.pressSettled(page.getByRole("menuitem", { name: next }));
          await menuClosed(page);
          await page.getByRole("button", { name: `채팅 표시: ${next}` }).waitFor();
        },
        { ready: ({ page }) => page.getByRole("switch", { name: "Vim 키 바인딩" }) },
      ));

    if (profile.name === "tablet")
      test("opening a menu with the on-screen keyboard up takes the cursor out of the field", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          await fixture.openKeyboard();
          await fixture.press(page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }));
          await menuOpen(fixture, ["대화 되감기"]);
          await eventually(async () =>
            expect(
              await fixture.composer().evaluate((element) => element === document.activeElement),
            ).toBe(false),
          );
        }));

    if (profile.name === "desktop") {
      test("pointing at the context window meter shows its details above it until the pointer leaves", () =>
        withFixture(profile, "claude", async (fixture) => {
          const { page } = fixture;
          const meter = await box(page.getByRole("button", { name: METER }));
          await page.mouse.move(meter.x + meter.width / 2, meter.y + meter.height / 2);
          const details = page.getByRole("dialog", { name: DETAILS });
          await details.waitFor({ timeout: 1_000 });
          await fixture.settled(details);
          const card = await box(details);
          expect(card.y + card.height).toBeLessThanOrEqual(meter.y);
          expect(Math.abs(card.x + card.width / 2 - (meter.x + meter.width / 2))).toBeLessThan(2);
          expect(await details.textContent()).toContain("42% 사용됨");
          // Crossing from the meter onto the card keeps it open.
          await page.mouse.move(card.x + card.width / 2, card.y + card.height - 4, { steps: 4 });
          await page.waitForTimeout(400);
          expect(await details.count()).toBe(1);
          // Leaving both closes it after a short grace.
          await page.mouse.move(card.x + card.width + 120, card.y - 80);
          expect(await details.count()).toBe(1);
          await details.waitFor({ state: "detached", timeout: 1_000 });
        }));

      test("keyboard focus on the context window meter shows its details", () =>
        withFixture(profile, "claude", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          await page.mouse.move(0, profile.height / 2);
          for (let step = 0; step < 8; step += 1) {
            await page.keyboard.press("Tab");
            if ((await focused(page))?.startsWith("컨텍스트 용량")) break;
          }
          expect(await focused(page)).toMatch(METER);
          await page.getByRole("dialog", { name: DETAILS }).waitFor({ timeout: 1_000 });
        }));
    }

    if (profile.name === "tablet")
      test("tapping the context window meter shows its details until a tap elsewhere", () =>
        withFixture(profile, "claude", async (fixture) => {
          const { page } = fixture;
          await page.getByRole("button", { name: METER }).tap();
          const details = page.getByRole("dialog", { name: DETAILS });
          await details.waitFor({ timeout: 1_000 });
          await page.waitForTimeout(600);
          expect(await details.count()).toBe(1);
          await page.touchscreen.tap(200, 200);
          await details.waitFor({ state: "detached", timeout: 1_000 });
        }));
  });
