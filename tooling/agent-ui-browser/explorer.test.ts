import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import {
  clipboard,
  filesReady,
  menuItems,
  openRowMenu,
  row,
  rowNames,
  selectedNames,
  targets,
} from "./explorer-helpers";
import { changedPixels, eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** Holds a finger on `locator` as a long press does, which Android reports as a context menu. */
async function longPress(fixture: Fixture, locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  await fixture.cdp.send("Input.synthesizeTapGesture", {
    x: found.x + 10,
    y: found.y + found.height / 2,
    duration: 900,
    gestureSourceType: "touch",
  });
}

/** The overlay thumb has no role or name; it is found where it is drawn: the strip at the right
 * edge of the explorer's list, from its first row down, apart from the band of the open folder's
 * row (`folder`), whose selected fill reaches the edge while the list rests at its top. */
async function thumbStrips(fixture: Fixture, first: Locator, folder: Locator) {
  const [top, band] = await Promise.all([first.boundingBox(), folder.boundingBox()]);
  if (!top || !band) throw new Error("The explorer is not laid out");
  const x = fixture.profile.width - 14;
  const above = { x, y: top.y - 4, width: 14, height: band.y - 8 - (top.y - 4) };
  const y = band.y + band.height + 8;
  return [above, { x, y, width: 14, height: fixture.profile.height - y - 8 }];
}

/** Scrolls the explorer's list down by `distance` from `point` as its user does: a finger dragged
 * up the list, or the wheel, in steps. The thumb takes the first scroll event a list gets only as
 * where it started (patch 0002), and a page busy through a whole scroll sends a single scroll event
 * for it, which shows nothing. Each step waits until the page has `row` moved up, as a user watches
 * the list follow; the frame that moves it sends that step's scroll event. */
async function scrollListDown(
  fixture: Fixture,
  point: { x: number; y: number },
  row: Locator,
  distance: number,
) {
  const { page } = fixture;
  const steps = 4;
  const step = async (move: () => Promise<unknown>) => {
    const before = (await row.boundingBox())?.y ?? 0;
    await move();
    await eventually(
      async () => expect((await row.boundingBox())?.y ?? before).toBeLessThan(before),
      5_000,
    );
  };
  if (fixture.touch) {
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) =>
      fixture.cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x: point.x, y }],
      });
    await touch("touchStart", point.y);
    for (let index = 1; index <= steps; index += 1)
      await step(() => touch("touchMove", point.y - (distance * index) / steps));
    await touch("touchEnd", point.y - distance);
  } else {
    await page.mouse.move(point.x, point.y);
    for (let index = 0; index < steps; index += 1)
      await step(() => page.mouse.wheel(0, distance / steps));
    await page.mouse.move(fixture.profile.width / 2, 4);
  }
}

async function thumbPixels(fixture: Fixture, strips: Awaited<ReturnType<typeof thumbStrips>>) {
  const shot = await fixture.screenshot();
  let changed = 0;
  for (const strip of strips) changed += await changedPixels(fixture.page, shot, strip);
  return changed;
}

for (const profile of selectedProfiles())
  describe(`${profile.name} file explorer`, () => {
    test("the sort choice cycles 이름, 수정일 and 크기 and orders the rows by it", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          expect(await rowNames(page)).toEqual(["docs", "src", "My Report.md", "sample.md"]);
          await fixture.press(page.getByText("이름", { exact: true }));
          await page.getByText("수정일", { exact: true }).waitFor();
          // Folders stay first; the file changed last comes first.
          await eventually(async () =>
            expect(await rowNames(page)).toEqual(["docs", "src", "sample.md", "My Report.md"]),
          );
          await fixture.press(page.getByText("수정일", { exact: true }));
          await page.getByText("크기", { exact: true }).waitFor();
          await eventually(async () =>
            expect(await rowNames(page)).toEqual(["docs", "src", "My Report.md", "sample.md"]),
          );
          await fixture.press(page.getByText("크기", { exact: true }));
          await page.getByText("이름", { exact: true }).waitFor();
          expect(await page.getByText("수정일", { exact: true }).count()).toBe(0);
        },
        filesReady,
      ));

    test("a pressed folder opens and closes, and its menu's 폴더 접기 closes it", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          const child = page.getByText("retries.md", { exact: true });
          await fixture.press(page.getByText("docs", { exact: true }));
          await child.waitFor();
          expect(await rowNames(page)).toEqual([
            "docs",
            "한글 보고서.md",
            "retries.md",
            "src",
            "My Report.md",
            "sample.md",
          ]);
          expect(await selectedNames(page)).toEqual(["docs"]);
          await fixture.press(page.getByText("docs", { exact: true }));
          await child.waitFor({ state: "detached" });
          await fixture.press(page.getByText("docs", { exact: true }));
          await child.waitFor();
          // A secondary click comes after the tap's own events have ended.
          await fixture.settled(child);
          await openRowMenu(fixture, "docs");
          await eventually(async () =>
            expect(await menuItems(page)).toEqual([
              "새 파일",
              "새 폴더",
              "폴더 접기",
              "경로 복사",
              "상대 경로 복사",
              "이름 바꾸기",
              "복제",
              "삭제",
            ]),
          );
          await fixture.pressSettled(page.getByRole("menuitem", { name: "폴더 접기" }));
          await child.waitFor({ state: "detached" });
          expect(await rowNames(page)).toEqual(["docs", "src", "My Report.md", "sample.md"]);
        },
        filesReady,
      ));

    test("a pressed row reads as the selected one", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          expect(await selectedNames(page)).toEqual([]);
          await fixture.press(page.getByText("src", { exact: true }));
          await eventually(async () => expect(await selectedNames(page)).toEqual(["src"]));
          expect(await row(page, "docs").getAttribute("aria-selected")).toBe("false");
          await fixture.press(page.getByText("docs", { exact: true }));
          await eventually(async () => expect(await selectedNames(page)).toEqual(["docs"]));
          expect(await row(page, "src").getAttribute("aria-selected")).toBe("false");
        },
        filesReady,
      ));

    test("an empty workspace says it has no files, or none shown while hidden files are hidden", () =>
      withFixture(
        profile,
        "files&explorer=empty",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "숨겨진 파일 숨기기" }));
          await page.getByText("표시되는 파일이 없습니다.", { exact: true }).waitFor();
          expect(await page.getByText("파일 없음", { exact: true }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByText("파일 없음", { exact: true }) },
      ));

    test("hidden entries leave and return with the hidden files toggle", () =>
      withFixture(
        profile,
        "files&explorer=hidden",
        async (fixture) => {
          const { page } = fixture;
          expect(await rowNames(page)).toEqual([".github", ".env"]);
          await fixture.press(page.getByRole("button", { name: "숨겨진 파일 숨기기" }));
          await page.getByText("표시되는 파일이 없습니다.", { exact: true }).waitFor();
          expect(await rowNames(page)).toEqual([]);
          await fixture.press(
            page.getByRole("button", { name: "숨겨진 파일 숨기기", pressed: true }),
          );
          await eventually(async () => expect(await rowNames(page)).toEqual([".github", ".env"]));
        },
        { ready: ({ page }) => page.getByText(".env", { exact: true }) },
      ));

    test("the explorer says it is loading until the Host lists the workspace", () =>
      withFixture(
        profile,
        "files&listing=held",
        async (fixture) => {
          const { page } = fixture;
          await page.waitForTimeout(300);
          expect(await rowNames(page)).toEqual([]);
          await fixture.press(page.getByRole("button", { name: "목록 멈춤" }));
          await page.getByText("sample.md", { exact: true }).waitFor();
          expect(await page.getByText("파일 불러오는 중...", { exact: true }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByText("파일 불러오는 중...", { exact: true }) },
      ));

    test("a failed listing offers 다시 시도, and 뒤로 when a row is selected", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          const failNext = page.getByRole("button", { name: "목록 실패" });
          const retry = page.getByText("다시 시도", { exact: true });
          const back = page.getByText("뒤로", { exact: true });
          await fixture.press(failNext);
          await fixture.press(page.getByRole("button", { name: "파일 새로고침" }));
          await page.getByText("EACCES: permission denied, scandir '/fixture/'").waitFor();
          await retry.waitFor();
          expect(await back.count()).toBe(0);
          await fixture.press(retry);
          await page.getByText("sample.md", { exact: true }).waitFor();
          await fixture.press(failNext);
          await fixture.press(page.getByText("docs", { exact: true }));
          await page.getByText("EACCES: permission denied, scandir '/fixture/docs'").waitFor();
          await retry.waitFor();
          await fixture.press(back);
          await page.getByText("sample.md", { exact: true }).waitFor();
          expect(await selectedNames(page)).toEqual([]);
        },
        filesReady,
      ));

    test("the tree has one Tab stop, navigates visible rows, and activates on keydown", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          const focused = () =>
            page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
          const docs = row(page, "docs");
          const child = row(page, "retries.md");
          await page.getByRole("button", { name: "파일 새로고침" }).focus();
          await page.keyboard.press("Tab");
          expect(await focused()).toBe("docs");
          expect(await docs.getAttribute("aria-level")).toBe("1");
          expect(await docs.getAttribute("aria-expanded")).toBe("false");
          await page.keyboard.press("ArrowDown");
          expect(await focused()).toBe("src");
          await page.keyboard.press("Home");
          expect(await focused()).toBe("docs");
          await page.keyboard.press("End");
          expect(await focused()).toBe("sample.md");
          await page.keyboard.press("ArrowUp");
          expect(await focused()).not.toBe("sample.md");
          await page.keyboard.press("d");
          expect(await focused()).toBe("docs");
          expect(await page.locator('[role="treeitem"][tabindex="0"]').count()).toBe(1);

          await page.keyboard.down("Enter");
          await child.waitFor();
          expect(await docs.getAttribute("aria-expanded")).toBe("true");
          await page.keyboard.up("Enter");
          expect(await child.getAttribute("aria-level")).toBe("2");
          expect(
            await docs.getByRole("group").getByRole("treeitem", { name: "retries.md" }).count(),
          ).toBe(1);

          await page.keyboard.press("ArrowRight");
          expect(await focused()).toBe("한글 보고서.md");
          await page.keyboard.press("ArrowLeft");
          expect(await focused()).toBe("docs");
          await page.keyboard.press("ArrowLeft");
          expect(await docs.getAttribute("aria-expanded")).toBe("false");
          await child.waitFor({ state: "detached" });
          await page.keyboard.press("Space");
          await child.waitFor();
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("ArrowDown");
          expect(await focused()).toBe("retries.md");
          expect(await child.getAttribute("aria-expanded")).toBeNull();
          await page.keyboard.press("Space");
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "docs/retries.md" }]),
          );
        },
        filesReady,
      ));

    if (profile.touch)
      test("a long press selects a row and opens its menu without opening it", () =>
        withFixture(
          profile,
          "files",
          async (fixture) => {
            const { page } = fixture;
            await longPress(fixture, page.getByText("sample.md", { exact: true }));
            await eventually(async () => expect(await selectedNames(page)).toEqual(["sample.md"]));
            await eventually(async () =>
              expect(await menuItems(page)).toEqual([
                "새 파일",
                "새 폴더",
                "옆 패널에서 열기",
                "경로 복사",
                "상대 경로 복사",
                "다운로드",
                "이름 바꾸기",
                "복제",
                "삭제",
              ]),
            );
            await page.waitForTimeout(500);
            expect(await targets(fixture)).toEqual([]);
            // An action chosen there acts on the pressed row.
            await fixture.pressSettled(page.getByRole("menuitem", { name: "상대 경로 복사" }));
            await eventually(async () => expect(await clipboard(page)).toBe("sample.md"));
          },
          filesReady,
        ));

    // The original draws the overlay scrollbar beside the wide layout's list only.
    if (profile.name !== "phone")
      test("a long folder's overlay thumb rests hidden and shows while the list scrolls", () =>
        withFixture(
          profile,
          "files&explorer=large",
          async (fixture) => {
            const { page } = fixture;
            const folder = page.getByText("logs", { exact: true });
            await fixture.press(folder);
            await page.getByText("run-0001.log", { exact: true }).waitFor();
            // Nothing is pointed at in the list while the thumb is judged.
            if (!fixture.touch) await page.mouse.move(fixture.profile.width / 2, 4);
            const strip = await thumbStrips(
              fixture,
              page.getByText("docs", { exact: true }),
              folder,
            );
            await Bun.sleep(1_500);
            expect(await thumbPixels(fixture, strip)).toBe(0);
            const point = { x: fixture.profile.width / 2, y: (strip[1]?.y ?? 0) + 100 };
            await scrollListDown(fixture, point, folder, fixture.touch ? 300 : 400);
            await eventually(
              async () => expect(await thumbPixels(fixture, strip)).toBeGreaterThan(50),
              2_000,
            );
            await eventually(async () => expect(await thumbPixels(fixture, strip)).toBe(0), 4_000);
          },
          { ready: ({ page }) => page.getByText("logs", { exact: true }) },
        ));
  });
