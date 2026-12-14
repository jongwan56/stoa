import { describe, expect, test } from "bun:test";
import { type Fixture, selectedProfiles, withFixture } from "./harness";

/** Opens the finished turn's tool calls, which the original folds into a summary row. */
async function openTurn(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: /파일 \d+개 변경/ }));
  await fixture.page.getByRole("button", { name: "Edit src/config.ts" }).waitFor();
}

for (const profile of selectedProfiles())
  describe(`${profile.name} tool calls`, () => {
    test("each tool call starts collapsed and names its tool and target", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await openTurn(fixture);
        for (const name of [
          "Shell bun test src/config.test.ts",
          "Read src/config.ts",
          "Edit src/config.ts",
          "Write docs/retries.md",
        ])
          await page.getByRole("button", { name }).waitFor();
        expect(await page.getByText("1 pass").count()).toBe(0);
        expect(await page.getByText("+export const retries = 5;").count()).toBe(0);
      }));

    if (profile.name !== "phone") {
      test("a tool call expands in place to its details and collapses again", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          const shell = page.getByRole("button", { name: "Shell bun test src/config.test.ts" });
          await fixture.press(shell);
          await page.getByText("$ bun test src/config.test.ts").waitFor();
          await page.getByText("✓ reads the retry count").waitFor();
          await fixture.press(shell);
          await page.getByText("✓ reads the retry count").waitFor({ state: "detached" });
        }));

      test("an edit shows its diff: the removed and the added line", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          await fixture.press(page.getByRole("button", { name: "Edit src/config.ts" }));
          await page.getByText("@@ -1,2 +1,2 @@").waitFor();
          await page.getByText("-export const retries = 3;", { exact: true }).waitFor();
          await page.getByText("+export const retries = 5;", { exact: true }).waitFor();
          await page.getByText("export const timeoutMs = 10_000;", { exact: true }).waitFor();
        }));

      test("a read and a write show the file's content", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          await fixture.press(page.getByRole("button", { name: "Read src/config.ts" }));
          await page.getByText("export const timeoutMs = 10_000;").first().waitFor();
          const write = page.getByRole("button", { name: /^Write docs\/retries\.md/ });
          await fixture.press(write);
          await page.getByText("요청은 최대 5번 다시 시도합니다.").waitFor();
        }));
    } else {
      test("a tool call opens its details in a sheet that closes", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          await fixture.press(page.getByRole("button", { name: "Edit src/config.ts" }));
          const added = page.getByText("+export const retries = 5;", { exact: true });
          await added.waitFor();
          await page.getByText("-export const retries = 3;", { exact: true }).waitFor();
          await fixture.pressSettled(page.getByRole("button", { name: "닫기" }));
          await added.waitFor({ state: "detached" });
          // The next tool opens the same way after the first sheet has gone.
          await fixture.press(
            page.getByRole("button", { name: "Shell bun test src/config.test.ts" }),
          );
          await page.getByText("✓ reads the retry count").waitFor();
          await fixture.pressSettled(page.getByRole("button", { name: "닫기" }));
          await page.getByText("✓ reads the retry count").waitFor({ state: "detached" });
        }));
    }

    test("a running tool call shows while its turn runs", () =>
      withFixture(profile, "running", async ({ page }) => {
        await page.getByRole("button", { name: /^Shell bun run test/ }).waitFor();
        await page.getByRole("button", { name: "에이전트 중단" }).waitFor();
      }));
  });
