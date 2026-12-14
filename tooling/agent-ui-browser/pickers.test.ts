import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const MODEL = /^모델 선택 · /;
const THINKING = /^추론 강도 · /;
const MODE = /^권한 모드 · /;

/** A control by its accessible name: the last one, which on the phone is the model sheet's row. */
const control = (fixture: Fixture, name: string | RegExp) =>
  fixture.page.getByRole("button", { name }).last();

/** A list's search field, by the hint it shows while empty. */
const search = (fixture: Fixture, placeholder: string) =>
  fixture.page.getByPlaceholder(placeholder, { exact: true });

/** The controls that open lists, which show their chosen option's label too. */
const CONTROLS = ["권한 모드", "추론 강도", "모델 선택", "Effort", "Fast"];

/** An option of an open list by its label: text outside the controls that show a choice. */
const option = (fixture: Fixture, label: string) =>
  fixture.page
    .locator(
      `xpath=//*[text()=${JSON.stringify(label)} and not(ancestor::*[${CONTROLS.map(
        (name) => `starts-with(@aria-label, ${JSON.stringify(name)})`,
      ).join(" or ")}])]`,
    )
    .last();

/** The row an option's label sits in: its nearest ancestor with a role. */
const row = (fixture: Fixture, label: string) =>
  option(fixture, label).locator("xpath=ancestor::*[@role][1]");

/** How many icons a row draws: its own mark, and the check of the chosen option. */
const icons = (locator: Locator) => locator.locator("svg").count();

/** What the focused element is, by its accessible name or field hint. */
const focused = (fixture: Fixture) =>
  fixture.page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return null;
    return {
      tag: element.tagName,
      label: element.getAttribute("aria-label"),
      placeholder: element.getAttribute("placeholder"),
    };
  });

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator} has no box`);
  return box;
}

/** Presses where `at` is drawn, as a finger or pointer does, whatever covers it there. */
async function pressAt(fixture: Fixture, at: Locator | Box) {
  const box = "x" in at ? at : await boxOf(at);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (fixture.touch) await fixture.page.touchscreen.tap(x, y);
  else await fixture.page.mouse.click(x, y);
}

async function open(fixture: Fixture, name: string | RegExp, ready: Locator) {
  await fixture.press(control(fixture, name));
  await ready.waitFor();
  await fixture.settled(ready);
}

/** The original protocol requests of `type` the fixture Host received. */
const requested = (fixture: Fixture, type: string) =>
  fixture.request((request) => request.type === type, type);

async function noRequest(fixture: Fixture, type: string) {
  await Bun.sleep(300);
  expect(await fixture.protocol(type)).toEqual([]);
}

/** Opens the composer's model sheet on the phone, where the other controls are its rows. */
async function openModelSheet(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: MODEL }).first());
  await search(fixture, "모델 검색...").waitFor();
  await fixture.settled(control(fixture, MODE));
}

for (const profile of selectedProfiles())
  describe(`${profile.name} pickers`, () => {
    if (profile.name !== "phone") {
      test("the mode list offers each mode with its icon, marks the current one and switches on a press", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await open(fixture, MODE, option(fixture, "전체 권한"));
          await option(fixture, "전체 권한").waitFor();
          expect(await icons(row(fixture, "Default"))).toBe(2);
          expect(await icons(row(fixture, "전체 권한"))).toBe(1);
          await fixture.press(option(fixture, "전체 권한"));
          const request = await requested(fixture, "set_agent_mode_request");
          expect(request.modeId).toBe("full-access");
          await option(fixture, "전체 권한").waitFor({ state: "detached" });
          const chosen = fixture.page.getByRole("button", { name: "권한 모드 · 전체 권한" });
          await chosen.waitFor();
          if (profile.touch)
            await eventually(async () =>
              expect((await focused(fixture))?.label).toBe("권한 모드 · 전체 권한"),
            );
        }));

      test("an open list names its hidden close buttons for screen readers 닫기, not Dismiss", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await open(fixture, MODE, option(fixture, "전체 권한"));
          const hidden = (name: string) =>
            fixture.page.locator(`[role="button"][aria-label="${name}"]`);
          await eventually(async () => expect(await hidden("닫기").count()).toBe(2));
          expect(await hidden("Dismiss").count()).toBe(0);
        }));

      test("the short mode list skips search and supports arrows and Enter", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await open(fixture, MODE, option(fixture, "전체 권한"));
          expect(await search(fixture, "모드 검색...").count()).toBe(0);
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          expect((await requested(fixture, "set_agent_mode_request")).modeId).toBe("full-access");
          await option(fixture, "전체 권한").waitFor({ state: "detached" });
        }));

      test("the thinking list has no search field, moves with the arrow keys and picks with Enter", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await open(fixture, THINKING, option(fixture, "높음"));
          expect(await page.getByPlaceholder(/검색/).count()).toBe(0);
          expect(await icons(row(fixture, "낮음"))).toBe(2);
          expect(await icons(row(fixture, "높음"))).toBe(1);
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          const request = await requested(fixture, "set_agent_thinking_request");
          expect(request.thinkingOptionId).toBe("high");
          await page.getByRole("button", { name: "추론 강도 · 높음" }).waitFor();
        }));

      test("Escape and a press outside close a list without a choice", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await open(fixture, MODE, option(fixture, "전체 권한"));
          await page.keyboard.press("Escape");
          await option(fixture, "전체 권한").waitFor({ state: "detached" });
          await eventually(async () =>
            expect((await focused(fixture))?.label).toBe(
              profile.touch ? "권한 모드 · Default" : "에이전트에게 메시지...",
            ),
          );
          await open(fixture, THINKING, option(fixture, "높음"));
          await pressAt(fixture, page.getByText("왜 알림이 두 번 오나요?"));
          await option(fixture, "높음").waitFor({ state: "detached" });
          await noRequest(fixture, "set_agent_mode_request");
          await noRequest(fixture, "set_agent_thinking_request");
        }));

      test("pressing a list's control again closes the list", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          // An open list may take the rest of the Pane out of reach of assistive technology, so the
          // control is found where it was drawn.
          const at = await boxOf(control(fixture, THINKING));
          await open(fixture, THINKING, option(fixture, "높음"));
          await pressAt(fixture, at);
          await option(fixture, "높음").waitFor({ state: "detached" });
          await Bun.sleep(300);
          expect(await option(fixture, "높음").count()).toBe(0);
        }));

      test("a toolbar list opens above its control and stays on screen", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const trigger = await boxOf(control(fixture, MODE));
          await open(fixture, MODE, option(fixture, "전체 권한"));
          const first = await boxOf(row(fixture, "Default"));
          const last = await boxOf(row(fixture, "전체 권한"));
          expect(last.y + last.height).toBeLessThanOrEqual(trigger.y);
          expect(first.y).toBeGreaterThanOrEqual(0);
          expect(last.x + last.width).toBeLessThanOrEqual(profile.width);
        }));

      test("the model list shows the provider, each model with its id, filters by search and switches the model", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await open(fixture, MODEL, search(fixture, "모델 검색..."));
          await page.getByText("codex", { exact: true }).waitFor();
          await option(fixture, "gpt-5.4").waitFor();
          await option(fixture, "gpt-5.3-codex").waitFor();
          await eventually(async () => {
            const focus = await focused(fixture);
            if (profile.touch) expect(focus?.tag).toBe("DIV");
            else expect(focus?.placeholder).toBe("모델 검색...");
          });
          // On tablet the first physical key starts the search even after a touch opened it.
          await page.keyboard.press("5");
          await page.keyboard.type(".3");
          await option(fixture, "gpt-5.4").waitFor({ state: "detached" });
          await fixture.press(option(fixture, "GPT-5.3 Codex"));
          expect((await requested(fixture, "set_agent_model_request")).modelId).toBe(
            "gpt-5.3-codex",
          );
          await search(fixture, "모델 검색...").waitFor({ state: "detached" });
        }));

      test("a provider option's list shows each choice with its description and sets the chosen one", () =>
        withFixture(profile, "controls", async (fixture) => {
          await open(fixture, "Effort", option(fixture, "Thorough"));
          const picker = option(fixture, "Thorough").locator(
            'xpath=ancestor::*[@data-slot="combobox-content" or @data-slot="drawer-content"][1]',
          );
          expect(await picker.getByPlaceholder(/검색/).count()).toBe(0);
          for (const text of ["짧게 답합니다", "속도와 깊이를 맞춥니다", "끝까지 확인합니다"])
            await option(fixture, text).waitFor();
          expect(await icons(row(fixture, "Balanced"))).toBe(1);
          expect(await icons(row(fixture, "Thorough"))).toBe(0);
          await fixture.press(option(fixture, "Thorough"));
          const request = await requested(fixture, "agent.config.apply.request");
          expect(request).toMatchObject({ config: { options: { effort: "thorough" } } });
          await option(fixture, "끝까지 확인합니다").waitFor({ state: "detached" });
          await fixture.press(control(fixture, "Fast"));
          await fixture.request(
            (request) =>
              request.type === "agent.config.apply.request" &&
              Object.hasOwn(
                (request.config as { options?: Record<string, unknown> })?.options ?? {},
                "fast_mode",
              ),
            "Fast",
          );
        }));
    } else {
      test("the model sheet lists the model, thinking and mode as rows", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await openModelSheet(fixture);
          for (const name of [MODEL, THINKING, MODE])
            expect(await fixture.hittable(control(fixture, name))).toBe(true);
          expect(await control(fixture, MODE).textContent()).toContain("Default");
          const field = search(fixture, "모델 검색...");
          expect((await focused(fixture))?.tag).toBe("DIV");
          await fixture.press(field);
          await fixture.openKeyboard();
          expect((await focused(fixture))?.placeholder).toBe("모델 검색...");
        }));

      test("a row opens its short list as a sheet with a title and close button, and a press picks", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openModelSheet(fixture);
          await open(fixture, MODE, option(fixture, "전체 권한"));
          expect(await search(fixture, "모드 검색...").count()).toBe(0);
          // The sheet is titled after the list, beside the row that opened it.
          expect(await page.getByText("모드", { exact: true }).count()).toBe(2);
          const close = page.getByRole("button", { name: "닫기" }).last();
          await eventually(async () => expect(await fixture.hittable(close)).toBe(true), 3_000);
          const field = await focused(fixture);
          expect(field?.tag === "INPUT" || field?.tag === "TEXTAREA").toBe(false);
          expect(await icons(row(fixture, "Default"))).toBe(2);
          await fixture.pressSettled(option(fixture, "전체 권한"));
          expect((await requested(fixture, "set_agent_mode_request")).modeId).toBe("full-access");
          await option(fixture, "전체 권한").waitFor({ state: "detached" });
          await search(fixture, "모델 검색...").waitFor();
          await page.getByRole("button", { name: "권한 모드 · 전체 권한" }).waitFor();
        }));

      test("a list sheet closes by its close button or Escape without a choice, leaving the model sheet", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await openModelSheet(fixture);
          await open(fixture, MODE, option(fixture, "전체 권한"));
          await fixture.pressSettled(page.getByRole("button", { name: "닫기" }).last());
          await option(fixture, "전체 권한").waitFor({ state: "detached" });
          await open(fixture, THINKING, option(fixture, "높음"));
          await page.keyboard.press("Escape");
          await option(fixture, "높음").waitFor({ state: "detached" });
          await search(fixture, "모델 검색...").waitFor();
          await noRequest(fixture, "set_agent_mode_request");
          await noRequest(fixture, "set_agent_thinking_request");
        }));

      test("the thinking row offers Low and High and picks one", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await openModelSheet(fixture);
          await open(fixture, THINKING, option(fixture, "높음"));
          expect(await icons(row(fixture, "낮음"))).toBe(2);
          await fixture.pressSettled(option(fixture, "높음"));
          const request = await requested(fixture, "set_agent_thinking_request");
          expect(request.thinkingOptionId).toBe("high");
          await control(fixture, "추론 강도 · 높음").waitFor();
          await option(fixture, "낮음").waitFor({ state: "detached" });
        }));

      test("provider option rows list their choices: a toggle as on or off, a select with descriptions", () =>
        withFixture(profile, "controls", async (fixture) => {
          await openModelSheet(fixture);
          await open(fixture, "Fast", option(fixture, "켜짐"));
          await option(fixture, "꺼짐").waitFor();
          await fixture.pressSettled(option(fixture, "켜짐"));
          await fixture.request(
            (request) =>
              request.type === "agent.config.apply.request" &&
              (request.config as { options?: { fast_mode?: boolean } })?.options?.fast_mode ===
                true,
            "Fast on",
          );
          await option(fixture, "꺼짐").waitFor({ state: "detached" });
          await open(fixture, "Effort", option(fixture, "Thorough"));
          const picker = option(fixture, "Thorough").locator(
            'xpath=ancestor::*[@data-slot="combobox-content" or @data-slot="drawer-content"][1]',
          );
          expect(await picker.getByPlaceholder(/검색/).count()).toBe(0);
          await option(fixture, "끝까지 확인합니다").waitFor();
          await fixture.pressSettled(option(fixture, "Thorough"));
          await fixture.request(
            (request) =>
              request.type === "agent.config.apply.request" &&
              (request.config as { options?: { effort?: string } })?.options?.effort === "thorough",
            "Effort",
          );
        }));
    }
  });
