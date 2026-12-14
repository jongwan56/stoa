import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const settingsReady = ({ page }: Fixture) => page.getByRole("switch", { name: "추론 자동 펼치기" });

/** Flips a switch and checks the new value survives a reload. */
async function flip(fixture: Fixture, name: string) {
  const control = () => fixture.page.getByRole("switch", { name });
  const before = await control().isChecked();
  await fixture.press(control());
  await eventually(async () => expect(await control().isChecked()).toBe(!before));
  await fixture.reload(settingsReady);
  expect(await control().isChecked()).toBe(!before);
}

/** Picks `option` in the select named `name` and checks it survives a reload. */
async function choose(fixture: Fixture, name: string, option: string) {
  const { page } = fixture;
  await fixture.press(page.getByRole("button", { name: new RegExp(`^${name}: `) }));
  await fixture.pressSettled(page.getByRole("menuitem", { name: option }));
  const chosen = page.getByRole("button", { name: `${name}: ${option}` });
  await chosen.waitFor();
  await fixture.reload(settingsReady);
  await chosen.waitFor();
}

/** Each section's title, then each of its rows' label and explanation, as the page shows them. */
const SECTIONS = [
  {
    title: "에이전트 대화",
    rows: [
      ["추론 자동 펼치기", "에이전트의 추론 섹션을 자동으로 펼칩니다."],
      ["채팅 표시", "대화 기록에 표시할 작업 세부 정보를 선택합니다."],
    ],
  },
  {
    title: "보내기",
    rows: [
      [
        "기본 전송",
        "Enter로 진행 중인 턴에 지시를 추가합니다. Command/Ctrl+Enter는 대기열에 넣습니다.",
      ],
    ],
  },
  { title: "편집기", rows: [["Vim 키 바인딩", "Stoa의 소스 파일 편집에 Vim 키를 사용합니다."]] },
] as const;

/** The accessible name of the focused element. */
function focusedName({ page }: Fixture) {
  return page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? null);
}

/** The labels of the open menu's items and which of them reads as checked. */
async function menuItems({ page }: Fixture) {
  const items = page.getByRole("menuitem");
  await items.first().waitFor();
  return Promise.all(
    (await items.all()).map(async (item) => ({
      label: (await item.innerText()).trim(),
      checked: await item.getAttribute("aria-checked"),
    })),
  );
}

for (const profile of selectedProfiles())
  describe(`${profile.name} 설정 > 화면과 입력`, () => {
    test("each section shows its title and each row its label, explanation and value", () =>
      withFixture(
        profile,
        "settings",
        async ({ page }) => {
          for (const section of SECTIONS) {
            await page.getByText(section.title, { exact: true }).waitFor();
            for (const [label, explanation] of section.rows) {
              await page.getByText(label, { exact: true }).waitFor();
              await page.getByText(explanation, { exact: true }).waitFor();
            }
          }
          // The rows' controls carry the label and, for a choice, the chosen value.
          expect(await page.getByRole("switch", { name: "추론 자동 펼치기" }).isChecked()).toBe(
            false,
          );
          // The conversation outline the original toggles never draws in a Stoa Pane.
          expect(await page.getByRole("switch", { name: "채팅 개요" }).count()).toBe(0);
          expect(await page.getByText("채팅 개요").count()).toBe(0);
          expect(await page.getByRole("switch", { name: "Vim 키 바인딩" }).isChecked()).toBe(false);
          await page.getByRole("button", { name: "채팅 표시: 턴 접기" }).waitFor();
          await page.getByRole("button", { name: "기본 전송: 지시" }).waitFor();
          if (!profile.touch) {
            await page.getByText("전송 단축키", { exact: true }).waitFor();
            await page.getByRole("button", { name: "전송 단축키: Enter" }).waitFor();
          }
        },
        { ready: settingsReady },
      ));

    test("a choice lists its options in order, checks the current one and closes with Escape", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const { page } = fixture;
          const trigger = page.getByRole("button", { name: "채팅 표시: 턴 접기" });
          await fixture.press(trigger);
          expect(await menuItems(fixture)).toEqual([
            { label: "전체", checked: "false" },
            { label: "도구 호출 접기", checked: "false" },
            { label: "턴 접기", checked: "true" },
          ]);
          await page.keyboard.press("Escape");
          await eventually(async () => expect(await page.getByRole("menuitem").count()).toBe(0));
          await trigger.waitFor();

          await fixture.press(page.getByRole("button", { name: "기본 전송: 지시" }));
          expect(await menuItems(fixture)).toEqual([
            { label: "중단", checked: "false" },
            { label: "지시", checked: "true" },
            { label: "대기열", checked: "false" },
          ]);
          await page.keyboard.press("Escape");
          await eventually(async () => expect(await page.getByRole("menuitem").count()).toBe(0));

          if (!profile.touch) {
            await fixture.press(page.getByRole("button", { name: "전송 단축키: Enter" }));
            expect(await menuItems(fixture)).toEqual([
              { label: "Enter", checked: "true" },
              { label: expect.stringMatching(/^(⌘|Ctrl)\+Enter$/), checked: "false" },
            ]);
            await page.keyboard.press("Escape");
          }
        },
        { ready: settingsReady },
      ));

    test("기본 전송's explanation follows its choice and the send shortcut", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const { page } = fixture;
          await choose(fixture, "기본 전송", "대기열");
          await page
            .getByText("Enter로 메시지를 대기열에 넣습니다. Command/Ctrl+Enter는 즉시 보냅니다.", {
              exact: true,
            })
            .waitFor();
          await choose(fixture, "기본 전송", "중단");
          await page
            .getByText(
              "Enter로 즉시 보내며 현재 턴을 중단합니다. Command/Ctrl+Enter는 대기열에 넣습니다.",
              { exact: true },
            )
            .waitFor();
          if (profile.touch) return;
          await fixture.press(page.getByRole("button", { name: /^전송 단축키: / }));
          await fixture.pressSettled(page.getByRole("menuitem", { name: /\+Enter$/ }));
          await page
            .getByText(
              /^(⌘|Ctrl)\+Enter로 현재 요청을 새 메시지로 바꿉니다\. Enter는 줄바꿈입니다\.$/,
            )
            .waitFor();
        },
        { ready: settingsReady },
      ));

    if (!profile.touch)
      test("the keyboard moves through the controls in order, flips switches and picks choices", () =>
        withFixture(
          profile,
          "settings",
          async (fixture) => {
            const { page } = fixture;
            const reasoning = page.getByRole("switch", { name: "추론 자동 펼치기" });
            await reasoning.focus();
            await page.keyboard.press("Space");
            await eventually(async () => expect(await reasoning.isChecked()).toBe(true));
            const order = [];
            for (let step = 0; step < 4; step += 1) {
              await page.keyboard.press("Tab");
              order.push(await focusedName(fixture));
            }
            expect(order).toEqual([
              "채팅 표시: 턴 접기",
              "전송 단축키: Enter",
              "기본 전송: 지시",
              "Vim 키 바인딩",
            ]);
            await page.keyboard.press("Shift+Tab");
            await page.keyboard.press("Enter");
            await page.getByRole("menuitem", { name: "중단" }).waitFor();
            await eventually(async () =>
              expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe(
                "menuitem",
              ),
            );
            await page.keyboard.press("ArrowDown");
            await page.keyboard.press("ArrowDown");
            await page.keyboard.press("Enter");
            const queued = page.getByRole("button", { name: "기본 전송: 대기열" });
            await queued.waitFor();
            await eventually(async () =>
              expect(await focusedName(fixture)).toBe("기본 전송: 대기열"),
            );
          },
          { ready: settingsReady },
        ));

    for (const name of ["추론 자동 펼치기", "Vim 키 바인딩"])
      test(`${name} keeps its new value across a reload`, () =>
        withFixture(profile, "settings", (fixture) => flip(fixture, name), {
          ready: settingsReady,
        }));

    test("채팅 표시 keeps its choice, and 전체 stops folding finished turns", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          await fixture.page.getByRole("button", { name: "채팅 표시: 턴 접기" }).waitFor();
          await choose(fixture, "채팅 표시", "전체");
          await fixture.goto("tools");
          await fixture.page.getByRole("button", { name: "Edit src/config.ts" }).waitFor();
          expect(await fixture.page.getByRole("button", { name: /파일 \d+개 변경/ }).count()).toBe(
            0,
          );
        },
        { ready: settingsReady },
      ));

    test("기본 전송 keeps its choice, and 대기열 queues while the agent runs", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          await choose(fixture, "기본 전송", "대기열");
          await fixture.goto("running");
          await fixture.press(fixture.composer());
          await fixture.page.keyboard.type("나중에");
          await fixture.press(fixture.page.getByRole("button", { name: "메시지 대기열에 추가" }));
          await fixture.page
            .getByRole("button", { name: "대기 중인 메시지를 지금 보내기" })
            .waitFor();
          expect(await fixture.sends()).toEqual([]);
        },
        { ready: settingsReady },
      ));

    if (!profile.touch)
      test("전송 단축키 keeps its choice, and then only ⌘/Ctrl+Enter sends", () =>
        withFixture(
          profile,
          "settings",
          async (fixture) => {
            await choose(fixture, "전송 단축키", "⌘+Enter");
            await fixture.goto("reasoning");
            await fixture.press(fixture.composer());
            await fixture.page.keyboard.type("줄");
            await fixture.page.keyboard.press("Enter");
            expect(await fixture.composer().inputValue()).toBe("줄\n");
            await fixture.page.keyboard.press("Control+Enter");
            await eventually(async () => expect(await fixture.sends()).toHaveLength(1));
          },
          { ready: settingsReady },
        ));
    else
      test("a touch screen without a mouse offers no send shortcut", () =>
        withFixture(
          profile,
          "settings",
          async ({ page }) => {
            await page.getByRole("button", { name: /^기본 전송: / }).waitFor();
            expect(await page.getByRole("button", { name: /^전송 단축키: / }).count()).toBe(0);
          },
          { ready: settingsReady },
        ));
  });
