import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";
import { backUntilGone, noRequest, pressPoint, requested, waitGone } from "./sheets-helpers";

const MODEL = /^모델 선택 · /;
const THINKING = /^추론 강도 · /;
const MODE = /^권한 모드 · /;
const METER = /^컨텍스트 용량/;
const GROUP = "파일 1개 변경 그리고 파일 1개 읽음";

/** A list's or sheet's search field, by the hint it shows while empty. */
const search = (fixture: Fixture, placeholder: string) =>
  fixture.page.getByPlaceholder(placeholder, { exact: true });

/** The topmost close button: the open sheet's or dialog's own. */
const closeButton = (fixture: Fixture) => fixture.page.getByRole("button", { name: "닫기" }).last();

/** A finger dragging from `fromY` to `toY` at `x`, in small steps as a hand moves. */
async function drag(fixture: Fixture, x: number, fromY: number, toY: number) {
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number) =>
    fixture.cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });
  await touch("touchStart", fromY);
  const steps = 12;
  for (let step = 1; step <= steps; step += 1) {
    await touch("touchMove", fromY + ((toY - fromY) * step) / steps);
    await fixture.page.waitForTimeout(16);
  }
  await touch("touchEnd", toY);
}

/** A press on the dimmed screen above a bottom sheet. */
const pressAbove = (fixture: Fixture) => pressPoint(fixture, fixture.profile.width / 2, 60);

/** Keeps the Agent Pane `width` pixels wide, as a split Tab does, so its toolbar folds. */
async function narrowPane({ page }: Fixture, width: number) {
  await page.addStyleTag({
    content: `[data-agent-root] { width: ${width}px !important; max-width: ${width}px !important; }`,
  });
}

/** Opens the composer's model sheet on the phone, where the other controls are its rows. */
async function openModelSheet(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: MODEL }).first());
  await search(fixture, "모델 검색...").waitFor();
  await fixture.settled(fixture.page.getByRole("button", { name: MODE }).last());
}

/** Opens the tools state's finished turn, which the original folds into a summary row. */
async function openTurn(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: /파일 \d+개 변경/ }));
  await fixture.page.getByRole("button", { name: "Edit src/config.ts" }).waitFor();
}

/** Shows the tool-group state with consecutive tool calls folded into one row. */
async function openToolGroup(fixture: Fixture) {
  const { page } = fixture;
  await fixture.goto("settings", ({ page }) => page.getByRole("button", { name: /^채팅 표시: / }));
  await fixture.press(page.getByRole("button", { name: /^채팅 표시: / }));
  await fixture.pressSettled(page.getByRole("menuitem", { name: "도구 호출 접기" }));
  await page.getByRole("button", { name: "채팅 표시: 도구 호출 접기" }).waitFor();
  await fixture.goto("tool-group");
  await page.getByRole("button", { name: GROUP }).waitFor();
}

for (const profile of selectedProfiles())
  describe(`${profile.name} sheets and folded controls`, () => {
    if (profile.name === "phone") {
      test("the model sheet is titled and closes by its button, Escape and Back", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const field = search(fixture, "모델 검색...");
          await openModelSheet(fixture);
          await page.getByText("모델 선택", { exact: true }).waitFor();
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(field);
          await openModelSheet(fixture);
          await page.keyboard.press("Escape");
          await waitGone(field);
          await openModelSheet(fixture);
          await backUntilGone(page, field);
          await noRequest(fixture, "set_agent_model_request");
        }));

      test("the model row opens the provider's models in a sheet over the model sheet, and a choice closes only that sheet", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openModelSheet(fixture);
          await fixture.pressSettled(page.getByRole("button", { name: MODEL }).last());
          const models = page.getByRole("dialog", { name: "codex" });
          await models.waitFor();
          await page.getByRole("button", { name: "GPT-5.4 gpt-5.4" }).waitFor();
          await fixture.pressSettled(
            page.getByRole("button", { name: "GPT-5.3 Codex gpt-5.3-codex" }),
          );
          expect((await requested(fixture, "set_agent_model_request")).modelId).toBe(
            "gpt-5.3-codex",
          );
          await waitGone(models);
          await fixture.settled(page.getByRole("button", { name: MODE }).last());
          expect(await fixture.hittable(page.getByRole("button", { name: MODE }).last())).toBe(
            true,
          );
          expect(await search(fixture, "모델 검색...").count()).toBe(1);
        }));

      test("the provider's models sheet closes by its button, back to the model sheet", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openModelSheet(fixture);
          await fixture.pressSettled(page.getByRole("button", { name: MODEL }).last());
          const models = page.getByRole("dialog", { name: "codex" });
          await models.waitFor();
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(models);
          await search(fixture, "모델 검색...").waitFor();
          await noRequest(fixture, "set_agent_model_request");
        }));

      test("a tool call's sheet is titled by its tool and closes by Back", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          const edit = page.getByRole("button", { name: "Edit src/config.ts" });
          const added = page.getByText("+export const retries = 5;", { exact: true });
          await fixture.press(edit);
          await added.waitFor();
          await page.getByText("Edit", { exact: true }).last().waitFor();
          await fixture.settled(closeButton(fixture));
          await backUntilGone(page, added);
        }));

      test("a folded run of tool calls opens in a sheet titled by its summary, under the sheet of the call it opens", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openToolGroup(fixture);
          await fixture.press(page.getByRole("button", { name: GROUP }));
          const edit = page.getByRole("button", { name: "Edit src/config.ts" });
          await edit.waitFor();
          await page.getByRole("button", { name: "Read src/config.ts" }).waitFor();
          await page.getByText(GROUP, { exact: true }).last().waitFor();
          await fixture.pressSettled(edit);
          const added = page.getByText("+export const retries = 5;", { exact: true });
          await added.waitFor();
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(added);
          await fixture.settled(edit);
          expect(await fixture.hittable(edit)).toBe(true);
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(edit);
        }));

      test("Back closes a folded run's sheet", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openToolGroup(fixture);
          await fixture.press(page.getByRole("button", { name: GROUP }));
          const edit = page.getByRole("button", { name: "Edit src/config.ts" });
          await edit.waitFor();
          await fixture.settled(edit);
          await backUntilGone(page, edit);
        }));

      test("the context window meter's details open in a sheet that closes by its button or Back", () =>
        withFixture(profile, "claude", async (fixture) => {
          const { page } = fixture;
          const meter = page.getByRole("button", { name: METER });
          const details = page.getByRole("dialog", { name: "컨텍스트 윈도우" });
          await fixture.press(meter);
          await details.getByText("42% 사용됨").waitFor();
          await details.getByText("컨텍스트 윈도우", { exact: true }).waitFor();
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(details);
          await fixture.press(meter);
          await details.waitFor();
          await fixture.settled(closeButton(fixture));
          await backUntilGone(page, details);
        }));

      test("a tool call's sheet opens at 60% of the screen, grows to 95% when its header is dragged up and closes when dragged down", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await openTurn(fixture);
          await fixture.press(page.getByRole("button", { name: "Edit src/config.ts" }));
          const title = page.getByText("Edit", { exact: true }).last();
          const added = page.getByText("+export const retries = 5;", { exact: true });
          await added.waitFor();
          await fixture.settled(title);
          const opened = await title.boundingBox();
          if (!opened) throw new Error("The sheet's title has no box");
          // The title sits just under the sheet's top edge, at 40% of the screen.
          expect(opened.y).toBeGreaterThan(profile.height * 0.4);
          expect(opened.y).toBeLessThan(profile.height * 0.5);
          await drag(fixture, profile.width / 2, opened.y, opened.y - profile.height * 0.4);
          await eventually(async () => {
            const grown = await title.boundingBox();
            if (!grown) throw new Error("The sheet's title has no box");
            // The sheet has moved up by the 35% between its detents, and stays there.
            expect(opened.y - grown.y).toBeGreaterThan(profile.height * 0.3);
            expect(opened.y - grown.y).toBeLessThan(profile.height * 0.4);
          }, 3_000);
          await fixture.settled(title);
          expect(await fixture.hittable(added)).toBe(true);
          const grown = await title.boundingBox();
          if (!grown) throw new Error("The sheet's title has no box");
          await drag(fixture, profile.width / 2, grown.y, profile.height - 8);
          await waitGone(added);
        }));

      test("the model sheet opens at 80% of the screen and grows to 90% when its header is dragged up", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openModelSheet(fixture);
          const title = page.getByText("모델 선택", { exact: true });
          await fixture.settled(title);
          const opened = await title.boundingBox();
          if (!opened) throw new Error("The sheet's title has no box");
          expect(opened.y).toBeGreaterThan(profile.height * 0.2);
          expect(opened.y).toBeLessThan(profile.height * 0.3);
          await drag(fixture, profile.width / 2, opened.y, opened.y - profile.height * 0.2);
          await eventually(async () => {
            const grown = await title.boundingBox();
            if (!grown) throw new Error("The sheet's title has no box");
            expect(opened.y - grown.y).toBeGreaterThan(profile.height * 0.07);
            expect(opened.y - grown.y).toBeLessThan(profile.height * 0.13);
          }, 3_000);
          await fixture.settled(title);
          expect(await fixture.hittable(page.getByRole("button", { name: MODE }).last())).toBe(
            true,
          );
        }));

      test("a press on the dimmed screen above a sheet closes it without reaching the Pane", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          const field = search(fixture, "모델 검색...");
          await openModelSheet(fixture);
          await pressAbove(fixture);
          await waitGone(field);
          await openTurn(fixture);
          const added = page.getByText("+export const retries = 5;", { exact: true });
          await fixture.press(page.getByRole("button", { name: "Edit src/config.ts" }));
          await added.waitFor();
          await fixture.settled(closeButton(fixture));
          await pressAbove(fixture);
          await waitGone(added);
          // The turn the presses landed over stays open.
          await page.getByRole("button", { name: "Edit src/config.ts" }).waitFor();
          await fixture.goto("claude");
          const details = page.getByRole("dialog", { name: "컨텍스트 윈도우" });
          await fixture.press(page.getByRole("button", { name: METER }));
          await details.waitFor();
          await fixture.settled(closeButton(fixture));
          await pressAbove(fixture);
          await waitGone(details);
        }));
    } else {
      test("in a narrow Pane the folded controls keep search unfocused on touch and ready for desktop typing", () =>
        withFixture(profile, "controls", async (fixture) => {
          const { page } = fixture;
          await narrowPane(fixture, 460);
          await fixture.press(page.getByRole("button", { name: MODEL }));
          const dialog = page.getByRole("dialog");
          await dialog.getByText("모델 선택", { exact: true }).waitFor();
          for (const name of [/^codex 모델 2개/, THINKING, MODE, /^Fast/, /^Effort/])
            await dialog.getByRole("button", { name }).waitFor();
          const field = search(fixture, "모델 검색...");
          await fixture.settled(field);
          if (profile.touch) {
            expect(await dialog.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
            await fixture.press(field);
            await fixture.openKeyboard();
          }
          expect(await field.evaluate((element) => element === document.activeElement)).toBe(true);
        }));

      test("the folded controls' dialog closes by its button, Escape and a press outside", () =>
        withFixture(profile, "controls", async (fixture) => {
          const { page } = fixture;
          await narrowPane(fixture, 460);
          const model = page.getByRole("button", { name: MODEL });
          const title = page.getByRole("dialog").getByText("모델 선택", { exact: true });
          await fixture.press(model);
          await title.waitFor();
          await fixture.pressSettled(closeButton(fixture));
          await waitGone(title);
          await fixture.press(model);
          await title.waitFor();
          await page.keyboard.press("Escape");
          await waitGone(title);
          await fixture.press(model);
          await title.waitFor();
          await fixture.settled(closeButton(fixture));
          await pressPoint(fixture, 8, 8);
          await waitGone(title);
          await noRequest(fixture, "set_agent_model_request");
        }));

      test("choosing a model in the folded controls' dialog switches the model and closes it", () =>
        withFixture(profile, "controls", async (fixture) => {
          const { page } = fixture;
          await narrowPane(fixture, 460);
          await fixture.press(page.getByRole("button", { name: MODEL }));
          const dialog = page.getByRole("dialog");
          await fixture.pressSettled(dialog.getByRole("button", { name: /^codex 모델 2개/ }));
          await fixture.pressSettled(
            dialog.getByRole("button", { name: "GPT-5.3 Codex gpt-5.3-codex" }),
          );
          expect((await requested(fixture, "set_agent_model_request")).modelId).toBe(
            "gpt-5.3-codex",
          );
          await waitGone(dialog.getByText("모델 선택", { exact: true }));
        }));

      test("in a narrower toolbar the features open in a dialog titled 기능 whose rows set the options", () =>
        withFixture(profile, "controls", async (fixture) => {
          const { page } = fixture;
          await narrowPane(fixture, 560);
          await fixture.press(page.getByRole("button", { name: "에이전트 기능 열기" }));
          const dialog = page.getByRole("dialog").filter({ hasText: "기능" });
          await dialog.getByText("기능", { exact: true }).waitFor();
          await dialog.getByRole("button", { name: /^Effort/ }).waitFor();
          await fixture.pressSettled(dialog.getByRole("button", { name: /^Fast/ }));
          await fixture.pressSettled(page.getByRole("option", { name: "켜짐" }));
          await fixture.request(
            (request) =>
              request.type === "agent.config.apply.request" &&
              (request.config as { options?: { fast_mode?: boolean } })?.options?.fast_mode ===
                true,
            "Fast on",
          );
          await page.getByRole("option", { name: "켜짐" }).waitFor({ state: "detached" });
          await dialog.getByText("기능", { exact: true }).waitFor();
          await page.keyboard.press("Escape");
          await waitGone(dialog);
        }));

      test("a folded run of tool calls opens in place and folds again", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openToolGroup(fixture);
          const group = page.getByRole("button", { name: GROUP });
          const edit = page.getByRole("button", { name: "Edit src/config.ts" });
          await fixture.press(group);
          await edit.waitFor();
          await page.getByRole("button", { name: "Read src/config.ts" }).waitFor();
          await fixture.press(group);
          await waitGone(edit);
        }));
    }
  });
