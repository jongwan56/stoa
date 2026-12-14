import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { type Fixture, selectedProfiles, withFixture } from "./harness";

/** The icons drawn inside `owner`, as boxes in CSS pixels. Icons carry no name of their own. */
async function icons(owner: Locator) {
  await owner.waitFor();
  return owner.locator("svg").evaluateAll((svgs) =>
    svgs.map((svg) => {
      const box = svg.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    }),
  );
}

/** The nearest element holding both `text` and an icon: the row that icon marks. */
function markedRow(fixture: Fixture, text: string) {
  return fixture.page
    .getByText(text, { exact: true })
    .locator("xpath=ancestor::*[.//*[local-name()='svg']][1]");
}

for (const profile of selectedProfiles())
  describe(`${profile.name} icons and busy indicators`, () => {
    test(
      profile.name === "phone"
        ? "the model control shows its provider's mark"
        : "the model control shows its provider's mark beside a chevron",
      () =>
        withFixture(profile, "conversation", async (fixture) => {
          const drawn = await icons(fixture.page.getByRole("button", { name: /^모델 선택 / }));
          expect(drawn.length).toBe(profile.name === "phone" ? 1 : 2);
          for (const icon of drawn) expect(icon.width).toBeGreaterThanOrEqual(12);
        }),
    );

    test("each tool call is marked with its tool's icon", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: /파일 \d+개 변경/ }));
        for (const name of [
          "Shell bun test src/config.test.ts",
          "Read src/config.ts",
          "Edit src/config.ts",
          "Write docs/retries.md",
        ]) {
          const [icon] = await icons(page.getByRole("button", { name }));
          expect(icon?.width).toBeGreaterThanOrEqual(12);
        }
      }));

    test("the file explorer marks each folder and file with an icon before its name", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          for (const name of ["docs", "src", "My Report.md", "sample.md"]) {
            const row = markedRow(fixture, name);
            const [icon] = await icons(row);
            const label = await fixture.page.getByText(name, { exact: true }).boundingBox();
            expect(icon?.width).toBe(16);
            expect(icon && label && icon.x + icon.width <= label.x).toBe(true);
          }
        },
        { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
      ));

    test("the subagent list marks each subagent with its provider", () =>
      withFixture(profile, "tracks", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: "1개 실행 중" }));
        const row = page.getByRole("menuitem", { name: /^키보드 레이아웃 분석/ });
        const drawn = await icons(row);
        expect(drawn.length).toBeGreaterThan(0);
      }));

    test("a disconnected Pane immediately shows a busy indicator until it is back", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: "연결 끊김", exact: true }));
        const notice = page.getByRole("status").filter({ hasText: "다시 연결하는 중" });
        const busy = notice.getByRole("progressbar");
        await busy.waitFor({ timeout: 1_500 });
        const box = await busy.boundingBox();
        expect(box && [box.width, box.height]).toEqual([18, 18]);
        await busy.waitFor({ state: "detached" });
        await notice.waitFor({ state: "detached" });
      }));
  });
