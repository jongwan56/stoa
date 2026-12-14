import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { eventually, type Fixture } from "./harness";

export async function waitGone(locator: Locator) {
  await locator.waitFor({ state: "detached", timeout: 5_000 });
}

/** Presses where a finger or pointer lands at `x`, `y`, whatever is drawn there. */
export async function pressPoint(fixture: Fixture, x: number, y: number) {
  if (fixture.touch) await fixture.page.touchscreen.tap(x, y);
  else await fixture.page.mouse.click(x, y);
}

/** Android's Back, as the native shells deliver it to the Web, until `gone` has left: a sheet
 * still settling may let a Back pass. */
export async function backUntilGone(page: Page, gone: Locator) {
  await eventually(async () => {
    if (await gone.count())
      await page.evaluate(() =>
        window.dispatchEvent(new Event("stoa-native-back", { cancelable: true })),
      );
    await page.waitForTimeout(500);
    expect(await gone.count()).toBe(0);
  }, 8_000);
}

/** The original protocol requests of `type` the fixture Host received. */
export const requested = (fixture: Fixture, type: string) =>
  fixture.request((request) => request.type === type, type);

export async function noRequest(fixture: Fixture, type: string) {
  await Bun.sleep(300);
  expect(await fixture.protocol(type)).toEqual([]);
}
