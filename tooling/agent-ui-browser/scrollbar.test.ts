import { describe, expect, test } from "bun:test";
import { changedPixels, eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The overlay thumb has no role or name; it is found where it is drawn: a strip at the right
 * edge of the conversation, between the fixture's header and the composer. */
async function thumbPixels(fixture: Fixture) {
  const { page } = fixture;
  const header = await page.getByRole("combobox", { name: "Fixture 상태" }).boundingBox();
  const composer = await fixture.composer().boundingBox();
  if (!header || !composer) throw new Error("The conversation is not laid out");
  const top = header.y + header.height + 16;
  const rect = {
    x: fixture.profile.width - 14,
    y: top,
    width: 14,
    height: composer.y - top - 80,
  };
  return changedPixels(page, await fixture.screenshot(), rect);
}

/** Where the shown thumb is drawn: the top and bottom of the changed pixels in the strip that
 * `thumbPixels` reads, in CSS pixels, or null while it is hidden. */
async function thumbExtent(fixture: Fixture) {
  const { page } = fixture;
  const header = await page.getByRole("combobox", { name: "Fixture 상태" }).boundingBox();
  const composer = await fixture.composer().boundingBox();
  if (!header || !composer) throw new Error("The conversation is not laid out");
  const top = header.y + header.height + 16;
  const strip = { x: fixture.profile.width - 14, y: top, width: 14, height: composer.y - top };
  const data = (await fixture.screenshot()).toString("base64");
  return page.evaluate(
    async ({ data, strip }) => {
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const scale = bitmap.width / window.innerWidth;
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No 2D context");
      context.drawImage(bitmap, 0, 0);
      const width = Math.round(strip.width * scale);
      const height = Math.round(strip.height * scale);
      const pixels = context.getImageData(
        Math.round(strip.x * scale),
        Math.round(strip.y * scale),
        width,
        height,
      ).data;
      // The strip's most common color is the Pane's surface behind the thumb.
      const counts = new Map<number, number>();
      for (let index = 0; index < pixels.length; index += 4) {
        const color =
          ((pixels[index] ?? 0) << 16) | ((pixels[index + 1] ?? 0) << 8) | (pixels[index + 2] ?? 0);
        counts.set(color, (counts.get(color) ?? 0) + 1);
      }
      const color = [...counts].reduce((most, entry) => (entry[1] > most[1] ? entry : most))[0];
      const background = [(color >> 16) & 255, (color >> 8) & 255, color & 255];
      let first = -1;
      let last = -1;
      for (let row = 0; row < height; row += 1) {
        let changed = 0;
        for (let column = 0; column < width; column += 1) {
          const index = (row * width + column) * 4;
          const distance =
            Math.abs((pixels[index] ?? 0) - (background[0] ?? 0)) +
            Math.abs((pixels[index + 1] ?? 0) - (background[1] ?? 0)) +
            Math.abs((pixels[index + 2] ?? 0) - (background[2] ?? 0));
          if (distance > 24) changed += 1;
        }
        if (changed >= scale * 2) {
          if (first < 0) first = row;
          last = row;
        }
      }
      return first < 0 ? null : { top: strip.y + first / scale, bottom: strip.y + last / scale };
    },
    { data, strip },
  );
}

/** Scrolls the conversation up as its user does: the wheel, or a finger on a touch screen. */
async function scrollUp(fixture: Fixture) {
  const composer = await fixture.composer().boundingBox();
  const x = fixture.profile.width / 2;
  const y = (composer?.y ?? 400) / 2;
  if (fixture.touch)
    await fixture.cdp.send("Input.synthesizeScrollGesture", {
      x,
      y,
      yDistance: 300,
      gestureSourceType: "touch",
      speed: 1200,
    });
  else {
    await fixture.page.mouse.move(x, y);
    await fixture.page.mouse.wheel(0, -400);
  }
}

// The original draws the overlay scrollbar beside the wide layout's conversation only.
for (const profile of selectedProfiles().filter((profile) => profile.name !== "phone"))
  describe(`${profile.name} overlay scrollbar`, () => {
    test("the thumb is hidden at rest and while new output follows the bottom", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await fixture.page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.").waitFor();
        await Bun.sleep(1_500);
        const grip = fixture.page.getByTestId("workspace-overlay-scrollbar-grab").first();
        expect(await grip.evaluate((element) => element.tabIndex)).toBe(-1);
        expect(await thumbPixels(fixture)).toBe(0);
        await fixture.page.getByRole("button", { name: "도구 결과" }).click();
        await fixture.page.getByRole("button", { name: /^Shell printf fixture/ }).waitFor();
        await Bun.sleep(400);
        expect(await thumbPixels(fixture)).toBe(0);
      }));

    test("the thumb shows while the user scrolls and fades a moment later", () =>
      withFixture(profile, "conversation", async (fixture) => {
        await fixture.page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.").waitFor();
        await Bun.sleep(1_500);
        await scrollUp(fixture);
        await eventually(async () => expect(await thumbPixels(fixture)).toBeGreaterThan(50), 2_000);
        await eventually(async () => expect(await thumbPixels(fixture)).toBe(0), 4_000);
      }));
  });

// Pointing at the thumb and dragging it need a mouse.
for (const profile of selectedProfiles().filter((profile) => !profile.touch))
  describe(`${profile.name} overlay scrollbar pointer`, () => {
    test("pointing at the thumb keeps it shown until the pointer leaves", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.").waitFor();
        await Bun.sleep(1_500);
        await scrollUp(fixture);
        const thumb = await eventually(async () => {
          const extent = await thumbExtent(fixture);
          if (!extent) throw new Error("The thumb is hidden");
          return extent;
        }, 2_000);
        await page.mouse.move(profile.width - 4, (thumb.top + thumb.bottom) / 2);
        await Bun.sleep(2_000);
        expect(await thumbPixels(fixture)).toBeGreaterThan(50);
        await page.mouse.move(profile.width / 2, (thumb.top + thumb.bottom) / 2);
        await eventually(async () => expect(await thumbPixels(fixture)).toBe(0), 4_000);
      }));

    test("dragging the thumb up scrolls the conversation up with it", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        const last = page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.");
        await last.waitFor();
        await Bun.sleep(1_500);
        await scrollUp(fixture);
        const thumb = await eventually(async () => {
          const extent = await thumbExtent(fixture);
          if (!extent) throw new Error("The thumb is hidden");
          return extent;
        }, 2_000);
        const before = (await last.boundingBox())?.y ?? 0;
        const middle = (thumb.top + thumb.bottom) / 2;
        await page.mouse.move(profile.width - 4, middle);
        await page.mouse.down();
        await page.mouse.move(profile.width - 4, middle - 120, { steps: 6 });
        // The thumb stays shown while it is held.
        await Bun.sleep(1_500);
        expect(await thumbPixels(fixture)).toBeGreaterThan(50);
        await page.mouse.up();
        const after = (await last.boundingBox())?.y ?? 0;
        expect(after - before).toBeGreaterThan(300);
        await page.getByRole("button", { name: "맨 아래로 스크롤" }).waitFor();
      }));
  });
