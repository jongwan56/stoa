import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const TASKS = "작업 5개 중 2개 완료";
const SUBAGENTS = "1개 실패, 2개 실행 중";
const SEND = "메시지 보내기";
const DROP_HINT = "파일을 놓아 첨부";
const IMPORT = "세션 가져오기";

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  return found;
}

/** The composer's frame: the field's first ancestor that draws a border. */
async function frame(fixture: Fixture) {
  return fixture.composer().evaluate((field) => {
    for (let node = field.parentElement; node; node = node.parentElement)
      if (Number.parseFloat(getComputedStyle(node).borderTopWidth) > 0)
        return node.getBoundingClientRect().toJSON() as DOMRect;
    throw new Error("The composer draws no frame");
  });
}

/** The Agent Pane's box. */
const pane = (fixture: Fixture) => box(fixture.page.locator("[data-agent-root]").first());

/** Keeps the Agent Pane `width` pixels wide, as a split Tab does. */
async function narrowPane({ page }: Fixture, width: number) {
  return page.addStyleTag({
    content: `[data-agent-root] { width: ${width}px !important; max-width: ${width}px !important; }`,
  });
}

/** How opaque `locator` is drawn, with every element around it. */
async function drawnOpacity(locator: Locator) {
  return locator.evaluate((element) => {
    let opacity = 1;
    for (let node: Element | null = element; node; node = node.parentElement)
      opacity *= Number(getComputedStyle(node).opacity);
    return opacity;
  });
}

/** Drags a text file over the composer and, in the drop phase, drops it there. */
async function dragFile(fixture: Fixture, name: string, phase: "enter" | "drop") {
  await fixture.composer().evaluate(
    (field, { name, phase }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["memo\n"], name, { type: "text/plain" }));
      const fire = (type: string) =>
        field.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }),
        );
      if (phase === "enter") {
        fire("dragenter");
        fire("dragover");
      } else fire("drop");
    },
    { name, phase },
  );
}

/** Where the composer sits in the Pane: centered, as wide as its column and near its bottom. */
async function expectColumn(fixture: Fixture, width: { min: number; max: number }) {
  const found = await frame(fixture);
  const area = await pane(fixture);
  const left = found.left - area.x;
  const right = area.x + area.width - found.right;
  expect(Math.abs(left - right)).toBeLessThanOrEqual(1.5);
  expect(found.width).toBeGreaterThanOrEqual(width.min);
  expect(found.width).toBeLessThanOrEqual(width.max);
  const below = area.y + area.height - found.bottom;
  expect(below).toBeGreaterThanOrEqual(0);
  expect(below).toBeLessThanOrEqual(40);
  return found;
}

for (const profile of selectedProfiles())
  describe(`${profile.name} composer dock`, () => {
    const wide = profile.name !== "phone";

    test("the composer sits at the bottom of the Pane in the conversation's column, under the track pills", () =>
      withFixture(profile, "tracks-many", async (fixture) => {
        const { page } = fixture;
        const subagents = page.getByRole("button", { name: SUBAGENTS, exact: true });
        await subagents.waitFor();
        const area = await pane(fixture);
        const column = wide
          ? { min: 700, max: 820 }
          : { min: area.width - 2 * 16 - 1, max: area.width };
        const found = await expectColumn(fixture, column);
        const pills = await box(subagents);
        expect(pills.y + pills.height).toBeLessThanOrEqual(found.top);
        // The pills start where the composer's column starts.
        const tasks = await box(page.getByRole("button", { name: TASKS, exact: true }));
        expect(Math.abs(tasks.x - found.left)).toBeLessThanOrEqual(1.5);
      }));

    if (wide)
      for (const colorScheme of ["light", "dark"] as const)
        test(`the composer and its track take the conversation's 800px reading column in ${colorScheme}`, () =>
          withFixture(
            profile,
            "tracks-many",
            async (fixture) => {
              const { page } = fixture;
              await page.getByRole("button", { name: TASKS, exact: true }).waitFor();
              const found = await expectColumn(fixture, { min: 800, max: 800 });
              const tasks = await box(page.getByRole("button", { name: TASKS, exact: true }));
              expect(Math.abs(tasks.x - found.left)).toBeLessThanOrEqual(1.5);
              // The conversation's rows sit in the same column.
              const message = page.getByText("키보드 문제를 여러 에이전트에게 나눠 맡겨 주세요.");
              const column = await message.evaluate((element) => {
                for (let node = element.parentElement; node; node = node.parentElement)
                  if (getComputedStyle(node).maxWidth === "800px")
                    return node.getBoundingClientRect().toJSON() as DOMRect;
                return null;
              });
              expect(column && [column.left, column.right]).toEqual([found.left, found.right]);
            },
            { colorScheme },
          ));

    if (wide)
      test("in a narrow Pane the composer fills the Pane between its gutters", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          await narrowPane(fixture, 460);
          await eventually(async () => {
            const found = await expectColumn(fixture, {
              min: 460 - 2 * 16 - 1,
              max: 460 - 2 * 16 + 1,
            });
            const tasks = await box(fixture.page.getByRole("button", { name: TASKS, exact: true }));
            expect(Math.abs(tasks.x - found.left)).toBeLessThanOrEqual(1.5);
          });
        }));

    if (wide)
      test("the composer gives its shortcut and one-line placeholder separate room", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const field = fixture.composer();
          const hint = fixture.page.getByText(/로 입력란에 포커스$/);
          await field.blur();

          const expectOneLine = () =>
            field.evaluate((element: HTMLTextAreaElement) => {
              // The resting composer has a taller minimum than one line. Measure its scroll
              // height in a single-line box to expose any wrapped placeholder.
              const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(element);
              const oneLine =
                parseFloat(lineHeight) + parseFloat(paddingTop) + parseFloat(paddingBottom);
              const previous = element.style.cssText;
              element.style.minHeight = "0";
              element.style.height = `${oneLine}px`;
              const scrollHeight = element.scrollHeight;
              element.style.cssText = previous;
              return { scrollHeight, oneLine };
            });

          const narrow = await narrowPane(fixture, 190);
          expect((await pane(fixture)).width).toBe(190);
          expect(await hint.isVisible()).toBe(false);
          let line = await expectOneLine();
          expect(line.scrollHeight).toBe(line.oneLine);
          await narrow.evaluate((style) => (style as HTMLStyleElement).remove());

          await narrowPane(fixture, 900);
          expect((await pane(fixture)).width).toBeGreaterThanOrEqual(800);
          line = await expectOneLine();
          expect(line.scrollHeight).toBe(line.oneLine);
          if (profile.touch) {
            expect(await hint.isVisible()).toBe(false);
            return;
          }

          await hint.waitFor();
          const hintBox = await box(hint);
          const content = await field.evaluate((element) => {
            const style = getComputedStyle(element);
            const padding = parseFloat(style.paddingRight);
            return { right: element.getBoundingClientRect().right - padding, padding };
          });
          expect(content.right).toBeLessThan(hintBox.x);
          expect(content.padding - hintBox.width).toBeCloseTo(12, 1);

          await field.focus();
          expect(await hint.isVisible()).toBe(false);
          expect(await field.evaluate((element) => getComputedStyle(element).paddingRight)).toBe(
            "0px",
          );
          await field.fill("보낼 메시지를 작성 중입니다.");
          await field.blur();
          expect(await hint.isVisible()).toBe(false);
          expect(await field.evaluate((element) => getComputedStyle(element).paddingRight)).toBe(
            "0px",
          );
        }));

    if (!profile.touch)
      test("queued messages, attachments and dropped files stay in reach under the track pills", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          await page.keyboard.type("다음 작업");
          await page.keyboard.press("Control+Enter");
          const edit = page.getByRole("button", { name: "대기열의 메시지 수정" });
          const sendNow = page.getByRole("button", { name: "대기 중인 메시지를 지금 보내기" });
          await sendNow.waitFor();
          const hint = page.getByText(DROP_HINT);
          await dragFile(fixture, "끌어온 메모.txt", "enter");
          await eventually(async () => expect(await drawnOpacity(hint)).toBe(1));
          await dragFile(fixture, "끌어온 메모.txt", "drop");
          await eventually(async () => expect(await drawnOpacity(hint)).toBe(0));
          const attachment = page.getByRole("button", { name: "끌어온 메모.txt" });
          await attachment.waitFor();
          const pills = page.getByRole("button", { name: SUBAGENTS, exact: true });
          for (const control of [edit, sendNow, attachment, pills])
            expect(await fixture.hittable(control)).toBe(true);
          const queued = await box(page.getByText("다음 작업", { exact: true }));
          expect((await box(pills)).y + (await box(pills)).height).toBeLessThanOrEqual(queued.y);
          expect(queued.y + queued.height).toBeLessThanOrEqual((await frame(fixture)).top);
          await fixture.press(sendNow);
          await eventually(async () =>
            expect(
              (await fixture.sends()).map((send) => (send.args as [{ text: string }])[0].text),
            ).toContain("다음 작업"),
          );
        }));

    if (!wide)
      test("full screen gives the editor the whole Pane over the tracks and gives them back", () =>
        withFixture(profile, "tracks-many", async (fixture) => {
          const { page } = fixture;
          const pills = page.getByRole("button", { name: SUBAGENTS, exact: true });
          await pills.waitFor();
          await fixture.press(fixture.composer());
          await page.keyboard.type("첫 줄");
          for (const line of ["둘째 줄", "셋째 줄"]) {
            await page.keyboard.press("Shift+Enter");
            await page.keyboard.type(line);
          }
          await fixture.press(page.getByRole("button", { name: "전체 화면", exact: true }));
          const exit = page.getByRole("button", { name: "전체 화면 종료" });
          await exit.waitFor();
          const area = await pane(fixture);
          await eventually(async () => {
            const field = await box(fixture.composer());
            expect(field.height).toBeGreaterThanOrEqual(area.height / 2);
            expect(await fixture.hittable(pills)).toBe(false);
          });
          // Its send rides along, steering the running turn.
          expect(
            await fixture.hittable(page.getByRole("button", { name: "보내고 지시 추가" })),
          ).toBe(true);
          await fixture.press(exit);
          await exit.waitFor({ state: "detached" });
          await eventually(async () => expect(await fixture.hittable(pills)).toBe(true));
          expect(await fixture.composer().inputValue()).toBe("첫 줄\n둘째 줄\n셋째 줄");
        }));
  });

for (const profile of selectedProfiles())
  describe(`${profile.name} draft composer`, () => {
    const wide = profile.name !== "phone";

    test("a new agent's draft shows its composer with the agent's controls at the Pane's bottom", () =>
      withFixture(profile, "draft", async (fixture) => {
        const { page } = fixture;
        await page
          .getByRole("button", { name: /^모델 선택 · 기본값 · GPT-5\.4$/ })
          .first()
          .waitFor();
        await page.getByRole("button", { name: "첨부 추가", exact: true }).waitFor();
        expect(await page.getByRole("button", { name: SEND }).isDisabled()).toBe(true);
        expect(await fixture.composer().getAttribute("placeholder")).toBeTruthy();
        const area = await pane(fixture);
        await expectColumn(
          fixture,
          wide ? { min: 700, max: 820 } : { min: area.width - 2 * 16 - 1, max: area.width },
        );
      }));

    test("a new agent's draft offers no session import, which Stoa's CLI does", () =>
      withFixture(profile, "draft", async (fixture) => {
        const { page } = fixture;
        await page
          .getByRole("button", { name: /^모델 선택 · 기본값 · GPT-5\.4$/ })
          .first()
          .waitFor();
        expect(await page.getByRole("button", { name: IMPORT }).count()).toBe(0);
        expect(await page.getByText(IMPORT).count()).toBe(0);
        expect(fixture.errors).toEqual([]);
      }));

    test("the draft's first send asks the Host to create the agent, and a refusal shows above the composer", () =>
      withFixture(profile, "draft", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await page.keyboard.type("새 에이전트를 만들어 주세요");
        await fixture.press(page.getByRole("button", { name: SEND }));
        const created = await fixture.request(
          (request) => request.type === "create_agent_request",
          "create_agent_request",
        );
        expect(created.initialPrompt).toBe("새 에이전트를 만들어 주세요");
        // Nothing was chosen, so the agent's own model, mode and thinking apply.
        expect(created.config).toMatchObject({ provider: "codex" });
        const config = created.config as Record<string, unknown>;
        expect([config.model, config.modeId, config.thinkingOptionId]).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
        // The fixture Host answers without an agent: the draft says so in its error row and the
        // composer's, both above the field, and gives the text back to send again.
        const refusal = page.getByText(/requestType=create_agent_request/);
        await eventually(async () => expect(await refusal.count()).toBe(2));
        const field = await frame(fixture);
        for (const found of await refusal.all())
          expect((await box(found)).y + (await box(found)).height).toBeLessThanOrEqual(field.top);
        await eventually(async () =>
          expect(await fixture.composer().inputValue()).toBe("새 에이전트를 만들어 주세요"),
        );
      }));
  });
