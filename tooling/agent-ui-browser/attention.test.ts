import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const LAST_WORDS = "남는 기기는 90일 동안 쓰지 않으면 지웁니다.";
const JUMP = "맨 아래로 스크롤";

const pressFixture = (fixture: Fixture, name: string) =>
  fixture.press(fixture.page.getByRole("button", { name, exact: true }));

const finishTurn = async (fixture: Fixture) => {
  await pressFixture(fixture, "작업 계속");
  await pressFixture(fixture, "작업 완료");
};

const clears = (fixture: Fixture) => fixture.protocol("clear_agent_attention");

async function band(fixture: Fixture) {
  const header = await fixture.page.getByRole("combobox", { name: "Fixture 상태" }).boundingBox();
  const field = await fixture.composer().boundingBox();
  if (!header || !field) throw new Error("The conversation is not laid out");
  return { top: header.y + header.height, bottom: field.y };
}

async function inView(fixture: Fixture, text: ReturnType<Fixture["page"]["getByText"]>) {
  if ((await text.count()) === 0) return false;
  const box = await text.boundingBox();
  if (!box) return false;
  const { top, bottom } = await band(fixture);
  const middle = box.y + box.height / 2;
  return middle > top && middle < bottom;
}

async function atEnd(fixture: Fixture) {
  const last = fixture.page.getByText(LAST_WORDS);
  await last.waitFor();
  await eventually(async () => expect(await inView(fixture, last)).toBe(true));
  return last;
}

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

for (const profile of selectedProfiles())
  describe(`${profile.name} pane attention`, () => {
    test("a completion while scrolled up stays unread until returning to the end", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await atEnd(fixture);
        await scrollUp(fixture, 1200);
        const jump = fixture.page.getByRole("button", { name: JUMP });
        await jump.waitFor();

        await finishTurn(fixture);
        await Bun.sleep(800);
        expect(await clears(fixture)).toHaveLength(0);

        await fixture.press(jump);
        await eventually(async () => expect(await clears(fixture)).toHaveLength(1));
      }));

    test("blur, focus return, and shortcuts do not clear an unread completion until interacting inside the Pane", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await atEnd(fixture);
        await finishTurn(fixture);
        await Bun.sleep(800);
        expect(await clears(fixture)).toHaveLength(0);

        await fixture.page.evaluate(() => {
          window.dispatchEvent(new Event("blur"));
          window.dispatchEvent(new Event("focus"));
        });
        await Bun.sleep(800);
        expect(await clears(fixture)).toHaveLength(0);

        if (!fixture.touch) {
          await fixture.page.keyboard.press("Meta+k");
          await fixture.page.keyboard.press("Escape");
          await Bun.sleep(300);
          expect(await clears(fixture)).toHaveLength(0);
        }

        await fixture.press(fixture.composer());
        await eventually(async () => expect(await clears(fixture)).toHaveLength(1));
      }));

    test("briefly passing through a hidden Pane does not mark it read, while dwelling on it does", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await atEnd(fixture);
        await pressFixture(fixture, "패널 숨김 전환");
        await finishTurn(fixture);

        // Show briefly (< 600ms dwell) and hide again.
        await pressFixture(fixture, "패널 숨김 전환");
        await Bun.sleep(150);
        await pressFixture(fixture, "패널 숨김 전환");
        await Bun.sleep(800);
        expect(await clears(fixture)).toHaveLength(0);

        // Return and stay on the Pane: clears after dwell.
        await pressFixture(fixture, "패널 숨김 전환");
        await eventually(async () => expect(await clears(fixture)).toHaveLength(1));
      }));
  });
