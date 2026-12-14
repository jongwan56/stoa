import { describe, expect, test } from "bun:test";
import { eventually, selectedProfiles, withFixture } from "./harness";

const SUBAGENT_READY = {
  ready: ({ page }: { page: import("playwright-core").Page }) =>
    page.getByText("가 높이 500px 미만에서 Composer를 접습니다."),
};

for (const profile of selectedProfiles())
  describe(`${profile.name} Agent Pane body`, () => {
    test("a read-only shared conversation names its agent's model and mode above it", () =>
      withFixture(
        profile,
        "readonly",
        async ({ page }) => {
          await page.getByText("GPT-5.4 · 낮음 · Default", { exact: true }).waitFor();
        },
        { ready: ({ page }) => page.getByText("화면 색과 크기를 정해 주세요.") },
      ));

    test("a subagent's Pane names what it does above its conversation", () =>
      withFixture(
        profile,
        "subagent",
        async ({ page }) => {
          await page.getByText("Explore · 키보드 코드 조사", { exact: true }).waitFor();
        },
        SUBAGENT_READY,
      ));

    test("a subagent's own subagents line up above its parent, and open as Panes", () =>
      withFixture(
        profile,
        "subagent",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "하위 에이전트 1개" }));
          await fixture.pressSettled(page.getByRole("menuitem", { name: /^키 매핑 확인/ }));
          const open = await fixture.request(
            (request) =>
              request.type === "openSubagent" && request.subagentId === "fixture-subagent-child",
            "child subagent open",
          );
          expect(open.subagentId).toBe("fixture-subagent-child");
        },
        SUBAGENT_READY,
      ));

    test("a Pane error stays visible until its close action is pressed", () =>
      withFixture(profile, "markdown&navigation=failing", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("link", { name: "공백 파일" }));
        const toast = page.getByRole("alert").filter({ hasText: "이 화면을 열 수 없습니다" });
        await toast.waitFor();
        await page.waitForTimeout(3_500);
        expect(await toast.isVisible()).toBe(true);
        await fixture.press(page.getByRole("button", { name: "닫기", exact: true }));
        await toast.waitFor({ state: "detached" });
      }));

    test("a message from another agent opens that agent's Pane from its sender", () =>
      withFixture(profile, "messages", async (fixture) => {
        const { page } = fixture;
        const sender = page.getByRole("button", { name: "리뷰 에이전트이(가) 보냄" });
        await sender.waitFor();
        await fixture.press(sender);
        await eventually(async () =>
          expect(await fixture.navigations()).toEqual([{ focusPane: "fixture-reviewer" }]),
        );
        expect(await page.getByRole("alert").count()).toBe(0);
      }));

    test("a message from an agent with no Pane here names its sender without offering to open it", () =>
      withFixture(profile, "messages&sender=unknown", async (fixture) => {
        const { page } = fixture;
        await page.getByText("리뷰 에이전트이(가) 보냄", { exact: true }).waitFor();
        expect(await page.getByRole("button", { name: "리뷰 에이전트이(가) 보냄" }).count()).toBe(
          0,
        );
      }));

    test("a subagent's 상위 에이전트 열기 brings its parent's Pane forward", () =>
      withFixture(
        profile,
        "subagent",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "상위 에이전트 열기" }));
          await eventually(async () =>
            expect(await fixture.navigations()).toEqual([{ focusPane: "fixture-parent-pane" }]),
          );
          expect(await page.getByRole("alert").count()).toBe(0);
          await fixture.composer().waitFor();
        },
        SUBAGENT_READY,
      ));
  });
