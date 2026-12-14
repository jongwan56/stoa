import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The Pane's find shortcut on the browser's platform, as the Host reads it. */
async function findShortcut({ page }: Fixture) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  return mac ? "Meta+f" : "Control+f";
}

/** Opens the conversation's find from a press on a sent message, as a user does in the Pane. */
async function openFind(fixture: Fixture) {
  const { page } = fixture;
  await fixture.press(
    page.getByText("테스트를 돌리고 재시도 횟수를 5로 올려 주세요.", { exact: true }),
  );
  await page.keyboard.press(await findShortcut(fixture));
  const query = page.getByRole("textbox", { name: "패널에서 찾기" });
  await query.waitFor();
  return query;
}

for (const profile of selectedProfiles())
  describe(`${profile.name} conversation find`, () => {
    test("find counts the conversation's matches, steps through them and closes", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        const query = await openFind(fixture);
        // Conversation find replaces nothing.
        expect(await page.getByRole("button", { name: "바꾸기 표시 전환" }).count()).toBe(0);
        await page.keyboard.type("재시도");
        const status = page.getByRole("status", { name: "검색 결과" });
        await status.getByText("1 / 3").waitFor();
        await page.keyboard.press("Enter");
        await status.getByText("2 / 3").waitFor();
        await page.keyboard.press("Shift+Enter");
        await status.getByText("1 / 3").waitFor();
        await fixture.press(page.getByRole("button", { name: "다음 일치 항목" }));
        await status.getByText("2 / 3").waitFor();
        await fixture.press(page.getByRole("button", { name: "이전 일치 항목" }));
        await status.getByText("1 / 3").waitFor();
        await fixture.press(query);
        await page.keyboard.press("Escape");
        await query.waitFor({ state: "detached" });
        const transcript = page.getByTestId("agent-chat-scroll");
        expect(await transcript.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await transcript.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
      }));

    test("a query without matches says so and stops stepping; 찾기 닫기 closes", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        const query = await openFind(fixture);
        await page.keyboard.type("없는말");
        await page.getByRole("status", { name: "검색 결과" }).getByText("일치 항목 없음").waitFor();
        await eventually(async () => {
          expect(await page.getByRole("button", { name: "이전 일치 항목" }).isDisabled()).toBe(
            true,
          );
          expect(await page.getByRole("button", { name: "다음 일치 항목" }).isDisabled()).toBe(
            true,
          );
        });
        await fixture.press(page.getByRole("button", { name: "찾기 닫기" }));
        await query.waitFor({ state: "detached" });
      }));

    test("the find shortcut in an open find takes the cursor back and selects the query", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        const query = await openFind(fixture);
        await page.keyboard.type("테스트");
        await fixture.press(
          page.getByText("테스트를 돌리고 재시도 횟수를 5로 올려 주세요.", { exact: true }),
        );
        await page.keyboard.press(await findShortcut(fixture));
        await eventually(async () =>
          expect(
            await query.evaluate((input: HTMLInputElement) => [
              document.activeElement === input,
              input.selectionStart,
              input.selectionEnd,
            ]),
          ).toEqual([true, 0, 3]),
        );
      }));
  });
