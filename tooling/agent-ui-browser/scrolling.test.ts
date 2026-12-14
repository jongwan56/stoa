import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The long conversation's last words, at the end of its last answer. */
const LAST_WORDS = "남는 기기는 90일 동안 쓰지 않으면 지웁니다.";
const JUMP = "맨 아래로 스크롤";
/** Every request of the long conversation says this after its number. */
const REQUEST = /^요청 \d+: 동기화와 알림 상태를 확인해 주세요\.$/;

/** The part of the screen the conversation shows: under the fixture's header, above the composer. */
async function band(fixture: Fixture) {
  const header = await fixture.page.getByRole("combobox", { name: "Fixture 상태" }).boundingBox();
  const field = await fixture.composer().boundingBox();
  if (!header || !field) throw new Error("The conversation is not laid out");
  return { top: header.y + header.height, bottom: field.y };
}

/** Whether the middle of what `text` names lies in the part of the screen the conversation shows. */
async function inView(fixture: Fixture, text: ReturnType<Fixture["page"]["getByText"]>) {
  if ((await text.count()) === 0) return false;
  const box = await text.boundingBox();
  if (!box) return false;
  const { top, bottom } = await band(fixture);
  const middle = box.y + box.height / 2;
  return middle > top && middle < bottom;
}

/** The first request the reader sees, which the tests hold their place by. */
async function readRequest(fixture: Fixture) {
  for (const request of await fixture.page.getByText(REQUEST).all())
    if (await inView(fixture, request)) {
      const box = await request.boundingBox();
      if (box) return { request, top: box.y };
    }
  throw new Error("No request in view");
}

/** Scrolls the conversation up by `distance` as its user does: the wheel, or a finger. */
async function scrollUp(fixture: Fixture, distance: number) {
  const { top, bottom } = await band(fixture);
  const x = fixture.profile.width / 2;
  const y = (top + bottom) / 2;
  if (fixture.touch)
    await fixture.cdp.send("Input.synthesizeScrollGesture", {
      x,
      y,
      yDistance: distance,
      gestureSourceType: "touch",
      speed: Math.max(1200, distance * 2),
    });
  else {
    await fixture.page.mouse.move(x, y);
    await fixture.page.mouse.wheel(0, -distance);
  }
}

/** Opens the long conversation and waits for it to settle at its end. */
async function atEnd(fixture: Fixture) {
  const last = fixture.page.getByText(LAST_WORDS);
  await last.waitFor();
  await eventually(async () => expect(await inView(fixture, last)).toBe(true));
  return last;
}

/** The fixture's control `name` in its header, pressed as this profile's user does. */
const pressFixture = (fixture: Fixture, name: string) =>
  fixture.press(fixture.page.getByRole("button", { name, exact: true }));

/** The tool call the fixture's 도구 결과 adds at the end of the conversation. */
const toolResult = (fixture: Fixture) =>
  fixture.page.getByRole("button", { name: /^Shell printf fixture/ });

for (const profile of selectedProfiles())
  describe(`${profile.name} conversation list`, () => {
    test("a long conversation opens at its end with no way down to offer", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await atEnd(fixture);
        await Bun.sleep(300);
        expect(await fixture.page.getByRole("button", { name: JUMP }).count()).toBe(0);
      }));

    test("scrolling up offers 맨 아래로 스크롤, which returns to the end and goes away", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        const last = await atEnd(fixture);
        await scrollUp(fixture, 1200);
        const jump = page.getByRole("button", { name: JUMP });
        await jump.waitFor();
        expect(await inView(fixture, last)).toBe(false);
        await fixture.press(jump);
        await eventually(async () => expect(await inView(fixture, last)).toBe(true));
        await jump.waitFor({ state: "detached" });
      }));

    test("new output at the end comes into view while the reader is there", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await pressFixture(fixture, "작업 계속");
        await pressFixture(fixture, "도구 결과");
        await toolResult(fixture).waitFor();
        await eventually(async () => {
          const box = await toolResult(fixture).boundingBox();
          const { top, bottom } = await band(fixture);
          expect(box !== null && box.y > top && box.y + box.height <= bottom).toBe(true);
        });
        await Bun.sleep(300);
        expect(await page.getByRole("button", { name: JUMP }).count()).toBe(0);
      }));

    test("new output waits below a reader who scrolled up, until 맨 아래로 스크롤", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await scrollUp(fixture, 600);
        const jump = page.getByRole("button", { name: JUMP });
        await jump.waitFor();
        const { request, top } = await readRequest(fixture);
        await pressFixture(fixture, "도구 결과");
        await toolResult(fixture).waitFor({ state: "attached" });
        await Bun.sleep(400);
        expect(Math.abs(((await request.boundingBox())?.y ?? 0) - top)).toBeLessThanOrEqual(1);
        expect(await inView(fixture, page.getByText(LAST_WORDS))).toBe(false);
        await fixture.press(jump);
        await eventually(async () => {
          const box = await toolResult(fixture).boundingBox();
          const { top, bottom } = await band(fixture);
          expect(box !== null && box.y > top && box.y + box.height <= bottom).toBe(true);
        });
        await jump.waitFor({ state: "detached" });
      }));

    test("older history loads up to the first request and the jump goes away back at the end", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        const last = await atEnd(fixture);
        // The fixture Host sends the newest thirty rows first.
        const first = page.getByText("요청 0: 동기화와 알림 상태를 확인해 주세요.", {
          exact: true,
        });
        expect(await first.count()).toBe(0);
        await eventually(async () => {
          await scrollUp(fixture, 4000);
          expect(await inView(fixture, first)).toBe(true);
        }, 45_000);
        const answer = await page.getByText("응답 0", { exact: true }).boundingBox();
        const request = await first.boundingBox();
        expect(request !== null && answer !== null && request.y < answer.y).toBe(true);

        const jump = page.getByRole("button", { name: JUMP });
        await fixture.press(jump);
        await eventually(async () => expect(await inView(fixture, last)).toBe(true));
        await jump.waitFor({ state: "detached", timeout: 3000 });
      }));

    test("loading older history keeps a live follow-up reply at the end", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await pressFixture(fixture, "실시간 답변");
        const followUp = page.getByText("백그라운드 작업이 끝나고 이어진 최종 답변입니다.", {
          exact: true,
        });
        await followUp.waitFor();
        await eventually(async () => expect(await inView(fixture, followUp)).toBe(true));

        const first = page.getByText("요청 0: 동기화와 알림 상태를 확인해 주세요.", {
          exact: true,
        });
        await eventually(async () => {
          await scrollUp(fixture, 4000);
          expect(await inView(fixture, first)).toBe(true);
        }, 45_000);

        const jump = page.getByRole("button", { name: JUMP });
        await fixture.press(jump);
        await eventually(async () => expect(await inView(fixture, followUp)).toBe(true));
        await jump.waitFor({ state: "detached", timeout: 3000 });
      }));

    test("hiding and showing the Pane keeps the reader's place, even when output arrives", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await scrollUp(fixture, 600);
        await page.getByRole("button", { name: JUMP }).waitFor();
        await Bun.sleep(300);
        const { request, top } = await readRequest(fixture);
        await pressFixture(fixture, "패널 숨김 전환");
        await pressFixture(fixture, "도구 결과");
        await Bun.sleep(300);
        await pressFixture(fixture, "패널 숨김 전환");
        await Bun.sleep(400);
        expect(Math.abs(((await request.boundingBox())?.y ?? 0) - top)).toBeLessThanOrEqual(1);
        await page.getByRole("button", { name: JUMP }).waitFor();
      }));

    test("a Pane hidden at the end shows output that arrived meanwhile at its end", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await pressFixture(fixture, "패널 숨김 전환");
        await pressFixture(fixture, "도구 결과");
        await Bun.sleep(300);
        await pressFixture(fixture, "패널 숨김 전환");
        await eventually(async () => {
          const box = await toolResult(fixture).boundingBox();
          const { top, bottom } = await band(fixture);
          expect(box !== null && box.y > top && box.y + box.height <= bottom).toBe(true);
        });
        expect(await page.getByRole("button", { name: JUMP }).count()).toBe(0);
      }));

    test("a remounted Pane opens the conversation at its end again", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await atEnd(fixture);
        await scrollUp(fixture, 1200);
        await page.getByRole("button", { name: JUMP }).waitFor();
        await pressFixture(fixture, "패널 다시 마운트");
        await atEnd(fixture);
        await Bun.sleep(300);
        expect(await page.getByRole("button", { name: JUMP }).count()).toBe(0);
      }));

    test("find lands on a match in history not loaded yet; 맨 아래로 스크롤 returns to the end", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        const last = await atEnd(fixture);
        await fixture.press(last);
        const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
        await page.keyboard.press(mac ? "Meta+f" : "Control+f");
        const query = page.getByRole("textbox", { name: "패널에서 찾기" });
        await query.waitFor();
        // Only the answer to the fourth request says this, far above the rows the Pane loaded.
        await page.keyboard.type("value = 7;");
        await page.getByRole("status", { name: "검색 결과" }).getByText("1 / 1").waitFor();
        const match = page.getByText("const value = 7;", { exact: true });
        await eventually(async () => expect(await inView(fixture, match)).toBe(true));
        await page.keyboard.press("Escape");
        await query.waitFor({ state: "detached" });
        await fixture.press(page.getByRole("button", { name: JUMP }));
        await eventually(async () => expect(await inView(fixture, last)).toBe(true), 15_000);
      }));

    if (!profile.touch)
      test("Page Up in the conversation leaves the end; End returns to it", () =>
        withFixture(profile, "conversation", async (fixture) => {
          const { page } = fixture;
          const last = await atEnd(fixture);
          // A press in the conversation gives it the keyboard, as the browser does for a feed.
          await fixture.press(last);
          await page.keyboard.press("PageUp");
          await page.keyboard.press("PageUp");
          const jump = page.getByRole("button", { name: JUMP });
          await jump.waitFor();
          // The browser scrolls by key smoothly; the reader presses End once it has stopped.
          await Bun.sleep(500);
          expect(await inView(fixture, last)).toBe(false);
          await page.keyboard.press("End");
          await eventually(async () => expect(await inView(fixture, last)).toBe(true));
          await jump.waitFor({ state: "detached" });
        }));

    test("an archived conversation without messages invites the first one", () =>
      withFixture(
        profile,
        "archived-empty",
        async (fixture) => {
          await Bun.sleep(300);
          expect(await fixture.page.getByRole("button", { name: JUMP }).count()).toBe(0);
        },
        // A conversation under an active composer keeps the composer's track clear instead.
        {
          ready: (fixture) =>
            fixture.page.getByText("메시지를 보내 대화를 시작하세요.", { exact: true }),
        },
      ));
  });
