import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The Claude agent's controls, by the names the composer gives them. */
const CLAUDE = {
  model: "모델 선택 · Opus 5.5",
  thinking: "추론 강도 · 보통",
  mode: "권한 모드 · 항상 묻기",
  fast: "빠른 모드 전환",
  meter: "컨텍스트 용량의 42% 사용",
};
const MODEL = /^모델 선택 · /;
const DICTATION = "받아쓰기 시작";
const VOICE_MODE = "음성 모드 켜기";

/** A control by its accessible name: the last one, which on the phone is the model sheet's row. */
const control = (fixture: Fixture, name: string | RegExp) =>
  fixture.page.getByRole("button", { name, exact: typeof name === "string" }).last();

/** A list's search field, by the hint it shows while empty. */
const search = (fixture: Fixture, placeholder: string) =>
  fixture.page.getByPlaceholder(placeholder, { exact: true });

/** An option of an open list by its accessible name. */
const option = (fixture: Fixture, name: string) =>
  fixture.page.getByRole("option", { name, exact: true });

/** The names of the open list's options, in order. */
const optionNames = (fixture: Fixture) =>
  fixture.page
    .getByRole("option")
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label")));

/** What the focused element is, by its accessible name or field hint. */
const focused = (fixture: Fixture) =>
  fixture.page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return null;
    return element.getAttribute("aria-label") ?? element.getAttribute("placeholder");
  });

/** The original protocol requests of `type` the fixture Host received, once one has come. */
const requested = (fixture: Fixture, type: string) =>
  fixture.request((request) => request.type === type, type);

/** A provider option change the fixture Host received. */
const featureSet = (fixture: Fixture, featureId: string, value: unknown) =>
  fixture.request(
    (request) =>
      request.type === "agent.config.apply.request" &&
      (request.config as { options?: Record<string, unknown> })?.options?.[featureId] === value,
    `${featureId} = ${String(value)}`,
  );

async function noRequest(fixture: Fixture, type: string) {
  await Bun.sleep(300);
  expect(await fixture.protocol(type)).toEqual([]);
}

/** Opens the composer's model sheet on the phone, where the other controls are its rows. */
async function openModelSheet(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: MODEL }).first());
  await fixture.page.getByRole("dialog", { name: "모델 선택" }).waitFor();
  await fixture.settled(control(fixture, MODEL));
}

/** Opens a control's list: in the toolbar, or on the phone from its row in the model sheet. */
async function openList(fixture: Fixture, name: string | RegExp, ready: Locator) {
  if (fixture.profile.name === "phone") {
    await openModelSheet(fixture);
    await fixture.pressSettled(control(fixture, name));
  } else await fixture.press(control(fixture, name));
  await ready.waitFor();
  await fixture.settled(ready);
}

/** Moves keyboard focus forward from the composer until it reaches the control named `name`. */
async function tabTo(fixture: Fixture, name: string | RegExp) {
  const { page } = fixture;
  await fixture.press(fixture.composer());
  for (let step = 0; step < 10; step += 1) {
    await page.keyboard.press("Tab");
    const at = await focused(fixture);
    if (at && (typeof name === "string" ? at === name : name.test(at))) return;
  }
  throw new Error(`Tab never reached ${name}`);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} agent controls`, () => {
    const phone = profile.name === "phone";

    test("a Claude agent's composer names its model, thinking, mode and fast mode with their values", () =>
      withFixture(profile, "claude", async (fixture) => {
        const { page } = fixture;
        if (!phone) {
          expect(await control(fixture, CLAUDE.model).textContent()).toContain("Opus 5.5");
          expect(await control(fixture, CLAUDE.thinking).textContent()).toContain("보통");
          expect(await control(fixture, CLAUDE.mode).textContent()).toContain("항상 묻기");
          await control(fixture, CLAUDE.fast).waitFor();
          return;
        }
        const trigger = page.getByRole("button", { name: CLAUDE.model }).first();
        expect(await trigger.textContent()).toContain("Opus 5.5");
        expect(await trigger.textContent()).toContain("보통");
        expect(await page.getByRole("button", { name: CLAUDE.thinking }).count()).toBe(0);
        await openModelSheet(fixture);
        for (const [name, title, value] of [
          [CLAUDE.model, "모델", "Opus 5.5"],
          [CLAUDE.thinking, "사고", "보통"],
          [CLAUDE.mode, "모드", "항상 묻기"],
          [CLAUDE.fast, "빠른 모드", "꺼짐"],
        ] as const) {
          const row = control(fixture, name);
          expect(await fixture.hittable(row)).toBe(true);
          expect(await row.textContent()).toBe(`${title}${value}`);
        }
      }));

    test("a Codex agent's composer names its speed and plan mode", () =>
      withFixture(profile, "codex", async (fixture) => {
        if (!phone) {
          const speed = control(fixture, "속도: 보통");
          // An icon-only select names its value without drawing it.
          expect(await speed.textContent()).toBe("");
          await control(fixture, "계획 모드 전환").waitFor();
          return;
        }
        await openModelSheet(fixture);
        expect(await control(fixture, "속도 선택").textContent()).toBe("속도보통");
        expect(await control(fixture, "계획 모드 전환").textContent()).toBe("계획꺼짐");
      }));

    test("Claude's modes are listed with their icons and a choice sets the mode", () =>
      withFixture(profile, "claude", async (fixture) => {
        await openList(fixture, CLAUDE.mode, option(fixture, "계획 모드"));
        expect(await optionNames(fixture)).toEqual([
          "계획 모드",
          "항상 묻기",
          "파일 편집 허용",
          "자동 모드",
          "권한 확인 건너뛰기",
        ]);
        for (const name of ["계획 모드", "항상 묻기", "파일 편집 허용", "권한 확인 건너뛰기"])
          expect(await option(fixture, name).locator("svg").count()).toBeGreaterThan(0);
        expect(await option(fixture, "항상 묻기").getAttribute("aria-selected")).toBe("true");
        await fixture.pressSettled(option(fixture, "계획 모드"));
        expect((await requested(fixture, "set_agent_mode_request")).modeId).toBe("plan");
        await control(fixture, "권한 모드 · 계획 모드").waitFor();
      }));

    test("Claude's effort levels are listed in Korean and a choice sets one", () =>
      withFixture(profile, "claude", async (fixture) => {
        await openList(fixture, CLAUDE.thinking, option(fixture, "최대"));
        expect(await optionNames(fixture)).toEqual(["낮음", "보통", "높음", "매우 높음", "최대"]);
        expect(await option(fixture, "보통").getAttribute("aria-selected")).toBe("true");
        await fixture.pressSettled(option(fixture, "매우 높음"));
        expect((await requested(fixture, "set_agent_thinking_request")).thinkingOptionId).toBe(
          "xhigh",
        );
        await control(fixture, "추론 강도 · 매우 높음").waitFor();
      }));

    test("Claude's models list with their descriptions under a header without a settings action, the search narrows them and a choice sets the model", () =>
      withFixture(profile, "claude", async (fixture) => {
        const { page } = fixture;
        const sonnet = page.getByRole("button", {
          name: "Sonnet 5 Sonnet 5 · Fast everyday model",
        });
        if (phone) {
          await openModelSheet(fixture);
          await fixture.pressSettled(control(fixture, CLAUDE.model));
        } else await fixture.press(control(fixture, CLAUDE.model));
        await page.getByRole("button", { name: "Opus 5.5 Opus 5.5 · Latest release" }).waitFor();
        await sonnet.waitFor();
        await page.getByText("claude", { exact: true }).waitFor();
        expect(await page.getByRole("button", { name: /설정 열기$/ }).count()).toBe(0);
        const field = search(fixture, "모델 검색...").last();
        await fixture.pressSettled(field);
        await field.fill("zzz");
        await page.getByText("조건에 맞는 모델이 없습니다").waitFor();
        await field.fill("sonnet");
        await page.getByRole("button", { name: /^Opus 5\.5/ }).waitFor({ state: "detached" });
        await fixture.pressSettled(sonnet);
        expect((await requested(fixture, "set_agent_model_request")).modelId).toBe(
          "claude-sonnet-5",
        );
        await sonnet.waitFor({ state: "detached" });
        await control(fixture, "모델 선택 · Sonnet 5").waitFor();
      }));

    test("fast mode turns on from its control", () =>
      withFixture(profile, "claude", async (fixture) => {
        if (phone) {
          await openList(fixture, CLAUDE.fast, option(fixture, "켜짐"));
          expect(await optionNames(fixture)).toEqual(["켜짐", "꺼짐"]);
          expect(await option(fixture, "꺼짐").getAttribute("aria-selected")).toBe("true");
          await fixture.pressSettled(option(fixture, "켜짐"));
        } else await fixture.press(control(fixture, CLAUDE.fast));
        await featureSet(fixture, "fast_mode", true);
        if (phone)
          await eventually(async () =>
            expect(await control(fixture, CLAUDE.fast).textContent()).toBe("빠른 모드켜짐"),
          );
      }));

    test("Codex's speed lists its tiers and plan mode turns on", () =>
      withFixture(profile, "codex", async (fixture) => {
        const speed = phone ? "속도 선택" : "속도: 보통";
        await openList(fixture, speed, option(fixture, "빠르게"));
        expect(await optionNames(fixture)).toEqual(["보통", "빠르게"]);
        expect(await option(fixture, "보통").getAttribute("aria-selected")).toBe("true");
        await fixture.pressSettled(option(fixture, "빠르게"));
        await featureSet(fixture, "service_tier", "fast");
        if (phone) {
          await eventually(async () =>
            expect(await control(fixture, "속도 선택").textContent()).toBe("속도빠르게"),
          );
          await fixture.pressSettled(control(fixture, "계획 모드 전환"));
          await fixture.pressSettled(option(fixture, "켜짐"));
        } else {
          await control(fixture, "속도: 빠르게").waitFor();
          await fixture.press(control(fixture, "계획 모드 전환"));
        }
        await featureSet(fixture, "plan_mode", true);
      }));

    test("ACP Auto Accept shows the approval shield with no icon supplied by the Host", () =>
      withFixture(profile, "acp-session-only", async (fixture) => {
        if (phone) await openModelSheet(fixture);
        const icon = control(fixture, "Auto Accept").locator("svg").first();
        expect(await icon.getAttribute("class")).toContain("lucide-shield-check");
      }));

    for (const speed of [
      {
        state: "codex-speed-settings",
        provider: "codex",
        title: "속도",
        inherited: "설정 따르기 · 빠르게",
        ordinary: "보통",
        key: "service_tier",
        value: "default",
      },
      {
        state: "claude-speed-settings",
        provider: "claude",
        title: "빠른 모드",
        inherited: "설정 따르기 · 켜짐",
        ordinary: "꺼짐",
        key: "fast_mode",
        value: false,
      },
    ]) {
      test(`${speed.state} distinguishes standard speed from following the native settings`, () =>
        withFixture(profile, speed.state, async (fixture) => {
          if (phone) await openModelSheet(fixture);
          const speedControl = (value: string) => control(fixture, `${speed.title}: ${value}`);
          const mark = (value: string) =>
            speedControl(value).locator("svg").first().locator("..").getAttribute("class");

          expect(await mark(speed.inherited)).toContain("text-warning");
          await fixture.pressSettled(speedControl(speed.inherited));
          expect(await option(fixture, speed.inherited).getAttribute("aria-selected")).toBe("true");
          await fixture.pressSettled(option(fixture, speed.ordinary));
          await featureSet(fixture, speed.key, speed.value);
          await eventually(async () => {
            expect(await mark(speed.ordinary)).not.toContain("text-warning");
          });

          // Following settings clears the override without saving; only the standard speed saved.
          await fixture.pressSettled(speedControl(speed.ordinary));
          expect(await option(fixture, speed.ordinary).getAttribute("aria-selected")).toBe("true");
          await fixture.pressSettled(option(fixture, "설정 따르기"));
          await featureSet(fixture, speed.key, null);
          await eventually(async () =>
            expect(await mark(speed.inherited)).toContain("text-warning"),
          );
          expect(
            (await fixture.requests())
              .filter((request) => request.method === "saveNativeSettings")
              .map((request) => request.args),
          ).toEqual([
            [{ provider: speed.provider, choices: { options: { [speed.key]: speed.value } } }],
          ]);
        }));
    }

    test("the context window meter names how full the window is and its details give the numbers", () =>
      withFixture(profile, "claude", async (fixture) => {
        const { page } = fixture;
        const meter = page.getByRole("button", { name: CLAUDE.meter });
        if (profile.name === "desktop") await meter.hover();
        else await fixture.press(meter);
        const details = page.getByRole("dialog", { name: "컨텍스트 윈도우" });
        await details.waitFor();
        for (const text of [
          "42% 사용됨",
          "토큰 84k개 사용 / 200k개 한도",
          "이 세션의 비용 · $1.23",
        ])
          await details.getByText(text, { exact: true }).waitFor();
      }));

    test("the composer offers no dictation or voice mode, for an agent or a draft", () =>
      withFixture(profile, "claude", async (fixture) => {
        const { page } = fixture;
        for (const state of ["claude", "codex", "draft"]) {
          if (state !== "claude") await fixture.goto(state);
          await page.getByRole("button", { name: MODEL }).first().waitFor();
          for (const name of [DICTATION, VOICE_MODE])
            expect(await page.getByRole("button", { name, exact: true }).count()).toBe(0);
        }
      }));

    test("a new agent's model list switches the provider, and the first send asks for it", () =>
      withFixture(profile, "draft-providers", async (fixture) => {
        const { page } = fixture;
        // Nothing is chosen yet: the draft shows the agent's own defaults.
        await page.getByRole("button", { name: "모델 선택 · 기본값 · GPT-5.4" }).first().waitFor();
        if (phone) await openModelSheet(fixture);
        // The default model's effort levels are offered before any model is chosen.
        await control(fixture, "추론 강도 · 기본값 · 낮음").waitFor();
        if (phone) await fixture.pressSettled(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        else await fixture.press(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        const providers = search(fixture, "모든 모델 검색...").last();
        await providers.waitFor();
        await page.getByRole("button", { name: "codex 모델 2개" }).waitFor();
        await fixture.pressSettled(page.getByRole("button", { name: "claude 모델 2개" }));
        await fixture.pressSettled(
          page.getByRole("button", { name: "Opus 5.5 Opus 5.5 · Latest release" }),
        );
        await control(fixture, "모델 선택 · Opus 5.5").waitFor();
        await fixture.request((request) => {
          const config = request.draftConfig as Record<string, unknown> | undefined;
          return (
            request.type === "provider.controls.list.request" &&
            config?.provider === "claude" &&
            config.model === "claude-opus-5-5"
          );
        }, "Claude's features");
        await control(fixture, "권한 모드 · 기본값 · 항상 묻기").waitFor();
        if (phone) await page.keyboard.press("Escape");
        await eventually(async () => expect(await page.getByRole("dialog").count()).toBe(0));
        await fixture.press(fixture.composer());
        await page.keyboard.type("새 에이전트");
        await fixture.press(page.getByRole("button", { name: "메시지 보내기" }));
        const created = await requested(fixture, "create_agent_request");
        expect(created.config).toMatchObject({ provider: "claude", model: "claude-opus-5-5" });
        // The mode shown is Claude's default and nobody chose it, so it is not sent.
        expect((created.config as Record<string, unknown>).modeId).toBeUndefined();
      }));

    test("a new agent's search lists every provider's models", () =>
      withFixture(profile, "draft-providers", async (fixture) => {
        const { page } = fixture;
        if (phone) {
          await openModelSheet(fixture);
          await fixture.pressSettled(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        } else await fixture.press(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        const field = search(fixture, "모든 모델 검색...").last();
        await fixture.press(field);
        await field.fill("o");
        for (const name of [/^Opus 5\.5/, /^Sonnet 5/, /^GPT-5\.3 Codex/])
          await page.getByRole("button", { name }).waitFor();
        await field.fill("qqq");
        await page.getByText("“qqq”에 해당하는 모델이 없습니다").waitFor();
        await noRequest(fixture, "set_agent_model_request");
      }));

    test("choices including mode auto-save by default", () =>
      withFixture(profile, "draft-providers", async (fixture) => {
        const { page } = fixture;
        const saves = async () =>
          (await fixture.requests()).filter((request) => request.method === "saveNativeSettings");
        if (phone) {
          await openModelSheet(fixture);
          await fixture.pressSettled(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        } else await fixture.press(control(fixture, "모델 선택 · 기본값 · GPT-5.4"));
        const field = search(fixture, "모든 모델 검색...").last();
        await fixture.pressSettled(field);
        await field.fill("5.3");
        await fixture.pressSettled(page.getByRole("button", { name: /^GPT-5\.3 Codex/ }).first());
        await eventually(async () =>
          expect((await saves()).map((request) => request.args)).toEqual([
            [{ provider: "codex", choices: { model: "gpt-5.3-codex" } }],
          ]),
        );
        // The fixture Host's project layer sets the model, and the toast says where.
        await page
          .getByText(
            "에이전트 설정에 저장했지만 프로젝트 (/workspace/.codex/config.toml) 설정이 우선합니다",
          )
          .waitFor();
        // Mode also auto-saves by default (no per-dropdown footer controls).
        if (phone) {
          await fixture.pressSettled(control(fixture, "권한 모드 · 기본값 · Default"));
        } else await fixture.press(control(fixture, "권한 모드 · 기본값 · Default"));
        await option(fixture, "전체 권한").waitFor();
        expect(await page.getByRole("button", { name: "기본값으로 저장" }).count()).toBe(0);
        await fixture.pressSettled(option(fixture, "전체 권한"));
        await control(fixture, "권한 모드 · 전체 권한").waitFor();
        await eventually(async () =>
          expect((await saves()).map((request) => request.args)).toEqual([
            [{ provider: "codex", choices: { model: "gpt-5.3-codex" } }],
            [{ provider: "codex", choices: { modeId: "full-access" } }],
          ]),
        );
      }));

    if (!phone)
      test("a provider without native settings skips model/mode saves while still saving ACP Auto Accept", () =>
        withFixture(profile, "acp-session-only", async (fixture) => {
          const { page } = fixture;
          const saves = async () =>
            (await fixture.requests()).filter((request) => request.method === "saveNativeSettings");
          await fixture.press(control(fixture, "모델 선택 · Copilot Auto"));
          await page.getByRole("button", { name: /^Copilot Fast/ }).waitFor();
          await fixture.press(page.getByRole("button", { name: /^Copilot Fast/ }).first());
          await control(fixture, "모델 선택 · Copilot Fast").waitFor();
          await fixture.press(control(fixture, "권한 모드 · Agent"));
          await option(fixture, "Plan").waitFor();
          expect(await page.getByRole("button", { name: "기본값으로 저장" }).count()).toBe(0);
          await fixture.press(option(fixture, "Plan"));
          await control(fixture, "권한 모드 · Plan").waitFor();
          expect(await saves()).toEqual([]);
          expect(
            await page
              .getByText("이 에이전트는 이 설정을 저장하지 않아 이 세션에만 적용했습니다")
              .count(),
          ).toBe(0);

          // Auto Accept is a Stoa-owned ACP option, so it auto-saves.
          await fixture.press(control(fixture, "Auto Accept"));
          await featureSet(fixture, "auto_accept", true);
          await eventually(async () =>
            expect((await saves()).map((request) => request.args)).toEqual([
              [{ provider: "copilot", choices: { options: { auto_accept: true } } }],
            ]),
          );
          await page.getByText("에이전트 설정에 저장했습니다").waitFor();
        }));

    if (!phone) {
      test("the controls open from the keyboard, the arrow keys and Enter choose, and Escape closes without a choice", () =>
        withFixture(profile, "claude", async (fixture) => {
          const { page } = fixture;
          await tabTo(fixture, CLAUDE.thinking);
          await page.keyboard.press("Enter");
          await option(fixture, "높음").waitFor();
          await fixture.settled(option(fixture, "높음"));
          await eventually(async () =>
            expect(await page.evaluate(() => document.activeElement?.role)).toBe("listbox"),
          );
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
          expect((await requested(fixture, "set_agent_thinking_request")).thinkingOptionId).toBe(
            "high",
          );
          await option(fixture, "높음").waitFor({ state: "detached" });
          await tabTo(fixture, CLAUDE.mode);
          await page.keyboard.press(" ");
          await fixture.settled(option(fixture, "계획 모드"));
          await page.keyboard.press("ArrowUp");
          await page.keyboard.press("Enter");
          expect((await requested(fixture, "set_agent_mode_request")).modeId).toBe("plan");
          await tabTo(fixture, CLAUDE.model);
          await page.keyboard.press("Enter");
          await eventually(async () => expect(await focused(fixture)).toBe("모델 검색..."));
          await page.keyboard.press("Escape");
          await search(fixture, "모델 검색...").waitFor({ state: "detached" });
          await eventually(async () =>
            expect(await focused(fixture)).toBe(
              profile.touch ? CLAUDE.model : "에이전트에게 메시지...",
            ),
          );
          await noRequest(fixture, "set_agent_model_request");
          await tabTo(fixture, CLAUDE.fast);
          await page.keyboard.press("Enter");
          await featureSet(fixture, "fast_mode", true);
        }));

      test("an icon-only control names its value in its tooltip", () =>
        withFixture(profile, "codex", async (fixture) => {
          if (fixture.touch) return;
          const { page } = fixture;
          for (const [name, text] of [
            ["속도: 보통", "속도: 보통"],
            ["계획 모드 전환", "계획 모드 전환"],
          ] as const) {
            await control(fixture, name).hover();
            await eventually(async () =>
              expect(await page.getByRole("tooltip").textContent()).toBe(text),
            );
            await page.mouse.move(0, profile.height / 2);
            await page.getByRole("tooltip").waitFor({ state: "detached" });
          }
        }));
    }
  });
