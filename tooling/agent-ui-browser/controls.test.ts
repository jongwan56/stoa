import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The Pane's find shortcut on the browser's platform, as the Host reads it. */
async function findShortcut({ page }: Fixture) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  return mac ? "Meta+f" : "Control+f";
}

/** Whether a choice says it is the chosen one. */
async function chosen(choice: Locator) {
  const [pressed, selected] = await Promise.all([
    choice.getAttribute("aria-pressed"),
    choice.getAttribute("aria-selected"),
  ]);
  return pressed === "true" || selected === "true";
}

/** Presses the focused control with a key, as a keyboard user does. */
async function activate(fixture: Fixture, control: Locator, key: "Enter") {
  await control.focus();
  await fixture.page.keyboard.press(key);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} buttons and simple controls`, () => {
    test("a setting's switch says whether it is on and flips with a press or the Enter key", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const vim = fixture.page.getByRole("switch", { name: "Vim 키 바인딩" });
          expect(await vim.isChecked()).toBe(false);
          await fixture.press(vim);
          await eventually(async () => expect(await vim.isChecked()).toBe(true));
          await activate(fixture, vim, "Enter");
          await eventually(async () => expect(await vim.isChecked()).toBe(false));
        },
        { ready: ({ page }) => page.getByRole("switch", { name: "Vim 키 바인딩" }) },
      ));

    test("a file with a preview shows it or its source, one at a time, by the 미리보기|소스 choice", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByText("sample.md", { exact: true }));
          const preview = page.getByRole("button", { name: "미리보기", exact: true });
          const source = page.getByRole("button", { name: "소스", exact: true });
          const heading = page.getByRole("heading", { name: "원본 파일 화면" });
          await heading.waitFor();
          expect(await chosen(preview)).toBe(true);
          expect(await chosen(source)).toBe(false);
          await fixture.press(source);
          await page.getByText("# 원본 파일 화면").waitFor();
          expect(await heading.count()).toBe(0);
          expect(await chosen(source)).toBe(true);
          expect(await chosen(preview)).toBe(false);
          // Choosing the shown view again keeps it.
          await fixture.press(source);
          await page.getByText("# 원본 파일 화면").waitFor();
          await activate(fixture, preview, "Enter");
          await heading.waitFor();
          expect(await chosen(preview)).toBe(true);
        },
        { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
      ));

    test("the explorer's toolbar actions are named buttons that act when pressed", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          for (const name of ["새 파일", "새 폴더", "숨겨진 파일 숨기기", "파일 새로고침"])
            expect(await page.getByRole("button", { name, exact: true }).isEnabled()).toBe(true);
          await fixture.press(page.getByRole("button", { name: "숨겨진 파일 숨기기" }));
          const show = page.getByRole("button", { name: "숨겨진 파일 숨기기", pressed: true });
          await show.waitFor();
          await activate(fixture, show, "Enter");
          await page.getByRole("button", { name: "숨겨진 파일 숨기기", pressed: false }).waitFor();
          const listed = (await fixture.protocol("file_explorer_request")).length;
          await fixture.press(page.getByRole("button", { name: "파일 새로고침" }));
          await eventually(async () =>
            expect((await fixture.protocol("file_explorer_request")).length).toBeGreaterThan(
              listed,
            ),
          );
          await fixture.press(page.getByRole("button", { name: "새 파일", exact: true }));
          await page.getByRole("textbox", { name: "파일 이름" }).waitFor();
        },
        { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
      ));

    test("find in a file steps through matches, replaces them and closes", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByText("export const retries = 3;"));
          await page.keyboard.press(await findShortcut(fixture));
          const query = page.getByRole("textbox", { name: "패널에서 찾기" });
          await query.waitFor();
          await page.keyboard.type("retries");
          await page.getByRole("status", { name: "검색 결과" }).getByText("1 / 1").waitFor();
          const previous = page.getByRole("button", { name: "이전 일치 항목" });
          const next = page.getByRole("button", { name: "다음 일치 항목" });
          expect(await previous.isEnabled()).toBe(true);
          expect(await next.isEnabled()).toBe(true);
          await fixture.press(next);
          const toggle = page.getByRole("button", { name: "바꾸기 표시 전환" });
          expect(await toggle.getAttribute("aria-expanded")).toBe("false");
          await fixture.press(toggle);
          await eventually(async () =>
            expect(await toggle.getAttribute("aria-expanded")).toBe("true"),
          );
          await fixture.press(page.getByRole("textbox", { name: "바꿀 내용" }));
          await page.keyboard.type("attempts");
          const replaceAll = page.getByRole("button", { name: "모두 바꾸기" });
          expect(await page.getByRole("button", { name: "바꾸기", exact: true }).isEnabled()).toBe(
            true,
          );
          await fixture.press(replaceAll);
          await page.getByText("export const attempts = 3;").waitFor();
          await eventually(async () => {
            expect(await previous.isDisabled()).toBe(true);
            expect(await next.isDisabled()).toBe(true);
            expect(await replaceAll.isDisabled()).toBe(true);
          });
          await fixture.press(page.getByRole("button", { name: "찾기 닫기" }));
          await query.waitFor({ state: "detached" });
        },
        { ready: ({ page }) => page.getByText("export const retries = 3;") },
      ));

    test("a diagram's toolbar zooms in and resets the view", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const diagram = page.getByRole("img", { name: "다이어그램", exact: true });
        await diagram.waitFor();
        await diagram.scrollIntoViewIfNeeded();
        // The toolbar shows while a pointer is over the diagram, and after a touch on it. The press
        // lands in the corner across from the toolbar, which a phone's narrow diagram reaches.
        const box = await diagram.boundingBox();
        if (!box) throw new Error("The diagram has no box");
        const corner = { position: { x: 8, y: box.height - 8 } };
        if (fixture.touch) await diagram.tap(corner);
        else await diagram.click(corner);
        const zoomIn = page.getByRole("button", { name: "확대" });
        const reset = page.getByRole("button", { name: "보기 초기화" });
        for (const name of ["축소", "전체 화면", "소스 보기"])
          await page.getByRole("button", { name }).waitFor();
        expect(await reset.isDisabled()).toBe(true);
        await fixture.press(zoomIn);
        await eventually(async () => expect(await reset.isEnabled()).toBe(true));
        await fixture.press(reset);
        await eventually(async () => expect(await reset.isDisabled()).toBe(true));
      }));

    test("a long sent message folds under 더 보기 and opens until 접기", () =>
      withFixture(profile, "messages", async (fixture) => {
        const { page } = fixture;
        const message = page.getByText(/^1\. 동기화 기록 1을/);
        const more = page.getByRole("button", { name: "더 보기" });
        await more.waitFor();
        // Folded, the message runs on past its toggle, which cuts it off; opened, it ends above it.
        const below = async (toggle: Locator) => {
          const [text, button] = await Promise.all([message.boundingBox(), toggle.boundingBox()]);
          if (!text || !button) throw new Error("The message or its toggle has no box");
          return text.y + text.height > button.y;
        };
        expect(await below(more)).toBe(true);
        await fixture.press(more);
        const less = page.getByRole("button", { name: "접기" });
        await less.waitFor();
        await eventually(async () => expect(await below(less)).toBe(false));
        await fixture.press(less);
        await more.waitFor();
        expect(await below(more)).toBe(true);
      }));

    test("a message from another agent names who sent it", () =>
      withFixture(profile, "messages", async (fixture) => {
        const { page } = fixture;
        const sender = page.getByRole("button", { name: "리뷰 에이전트이(가) 보냄" });
        await sender.waitFor();
        expect(await sender.isEnabled()).toBe(true);
        await page.getByText("리뷰를 마쳤습니다. 재시도 횟수만 확인해 주세요.").waitFor();
      }));

    test("a subagent Pane's callout offers its parent", () =>
      withFixture(
        profile,
        "subagent",
        async ({ page }) => {
          const open = page.getByRole("button", { name: "상위 에이전트 열기" });
          expect(await open.isEnabled()).toBe(true);
          await page.getByText("상위 에이전트", { exact: true }).waitFor();
        },
        { ready: ({ page }) => page.getByRole("button", { name: "상위 에이전트 열기" }) },
      ));

    test("/ marks Stoa's own commands with where they come from", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await page.keyboard.type("/");
        await page.getByLabel(/^\/clear/).waitFor();
        await page
          .getByLabel(/^\/clear/)
          .getByText("Stoa", { exact: true })
          .waitFor();
      }));

    if (profile.name === "phone")
      test("a long draft opens in a full-screen editor and comes back", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          await page.keyboard.type("첫 줄");
          for (const line of ["둘째 줄", "셋째 줄"]) {
            await page.keyboard.press("Shift+Enter");
            await page.keyboard.type(line);
          }
          const enter = page.getByRole("button", { name: "전체 화면", exact: true });
          await fixture.press(enter);
          const exit = page.getByRole("button", { name: "전체 화면 종료" });
          await exit.waitFor();
          expect(await fixture.composer().inputValue()).toBe("첫 줄\n둘째 줄\n셋째 줄");
          await fixture.press(exit);
          await exit.waitFor({ state: "detached" });
          await enter.waitFor();
        }));
  });
