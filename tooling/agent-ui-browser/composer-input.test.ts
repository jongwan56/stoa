import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const SEND = "메시지 보내기";
const ATTACH = "첨부 추가";
const DROP_HINT = "파일을 놓아 첨부";
/** The one-line message the reasoning state's conversation starts with. */
const SENT = "왜 알림이 두 번 오나요?";

/** A one-pixel PNG. */
/** A 16×12 blue HEIC photo, as `sips -s format heic` writes one. */
const HEIC =
  "AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABhm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAOZpcHJwAAAAxWlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAEAAAAAwAAAAJaXJvdAAAAAAQcGl4aQAAAAADCAgIAAAAcWh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//A3AAAAMAsAAAAwAAAwAecCShAAEAI0IBAQNwAAADALAAAAMAAAMAHqAUIEHAkw3iHuRZVNwICBgCogABAAlEAcBhcshEU2QAAAAZaXBtYQAAAAAAAAABAAEGgQIDBYaEAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAboAAAA/AAAAAW1kYXQAAAAAAAAATwAAADsoAa+i+kaBfP/7K96/7bf//7Ow/Vf/VR//82wJ/3FM90yyZ/og+cI5svt/zPo78ZJCL2FfgrcISbIrgA==";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

async function type(fixture: Fixture, text: string) {
  await fixture.press(fixture.composer());
  await fixture.page.keyboard.type(text);
}

/** Types `lines` at the end of the field, each after a Shift+Enter. */
async function typeLines(fixture: Fixture, lines: string[]) {
  const field = fixture.composer();
  if (!(await field.evaluate((element) => element === document.activeElement)))
    await fixture.press(field);
  await field.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(element.value.length, element.value.length),
  );
  for (const [index, line] of lines.entries()) {
    if (index > 0) await fixture.page.keyboard.press("Shift+Enter");
    await fixture.page.keyboard.type(line);
  }
}

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error(`${locator} has no box`);
  return found;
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

/** Drags `files` over the composer and, unless `drop` is false, drops them there. */
async function dragFiles(
  fixture: Fixture,
  files: ({ name: string; type: string } & ({ base64: string } | { size: number }))[],
  phase: "enter" | "drop",
) {
  await fixture.composer().evaluate(
    (field, { files, phase }) => {
      const transfer = new DataTransfer();
      for (const file of files) {
        const bytes =
          "size" in file
            ? new Uint8Array(file.size)
            : Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
        transfer.items.add(new File([bytes], file.name, { type: file.type }));
      }
      const fire = (type: string) =>
        field.dispatchEvent(
          new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }),
        );
      if (phase === "enter") {
        fire("dragenter");
        fire("dragover");
      } else fire("drop");
    },
    { files, phase },
  );
}

/** How far the conversation's `last` line ends above the composer's frame (negative: under it). */
async function gapAboveComposer(fixture: Fixture, last: Locator) {
  const line = await box(last);
  const frameTop = await fixture.composer().evaluate((field) => {
    // The frame is the field's first ancestor that draws a border.
    for (let node = field.parentElement; node; node = node.parentElement)
      if (Number.parseFloat(getComputedStyle(node).borderTopWidth) > 0)
        return node.getBoundingClientRect().top;
    return field.getBoundingClientRect().top;
  });
  return frameTop - (line.y + line.height);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} composer input`, () => {
    test("the field names what it takes in its placeholder", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        expect(await fixture.composer().getAttribute("placeholder")).toBe(
          profile.name === "phone"
            ? "메시지 작성 · @ 파일 · / 명령"
            : "메시지 작성 · @로 파일 첨부 · /로 명령과 스킬 선택",
        );
      }));

    test("an empty field holds a disabled send where it goes, with no voice controls", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        const send = page.getByRole("button", { name: SEND });
        await send.waitFor();
        expect(await send.isDisabled()).toBe(true);
        const slot = await box(send);
        for (const name of ["음성 모드 켜기", "받아쓰기 시작"])
          expect(await page.getByRole("button", { name }).count()).toBe(0);
        await type(fixture, "보낼 말");
        await eventually(async () => expect(await send.isEnabled()).toBe(true));
        expect(await box(send)).toEqual(slot);
        await fixture.composer().fill("");
        await eventually(async () => expect(await send.isDisabled()).toBe(true));
      }));

    test("the attachment button, the context window meter and send are one disc size, on one line", () =>
      withFixture(profile, "claude", async (fixture) => {
        const { page } = fixture;
        const attach = await box(page.getByRole("button", { name: ATTACH }));
        const meter = await box(page.getByTestId("context-window-meter"));
        const send = await box(page.getByRole("button", { name: SEND }));
        for (const disc of [meter, send]) {
          expect(disc.height).toBe(attach.height);
          expect(disc.y).toBe(attach.y);
        }
        expect(meter.width).toBe(meter.height);
      }));

    test("the field grows with its lines up to its limit, then scrolls, and shrinks once sent", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const field = fixture.composer();
        await type(fixture, "한 줄");
        const oneLine = (await box(field)).height;
        await typeLines(fixture, ["", "둘째 줄", "셋째 줄", "넷째 줄"]);
        await eventually(async () => expect((await box(field)).height).toBeGreaterThan(oneLine));
        const limit =
          profile.name === "phone" ? 160 : Math.max(160, Math.floor(profile.height * 0.5));
        await typeLines(
          fixture,
          Array.from({ length: 40 }, (_, line) => `${line}번째 줄`),
        );
        await eventually(async () => {
          const height = (await box(field)).height;
          expect(height).toBeGreaterThan(limit - 2);
          expect(height).toBeLessThanOrEqual(limit + 1);
        });
        expect(
          await field.evaluate((element) => element.scrollHeight > element.clientHeight + 1),
        ).toBe(true);
        await fixture.press(fixture.page.getByRole("button", { name: SEND }));
        await eventually(async () => expect(await fixture.sends()).toHaveLength(1));
        await eventually(async () =>
          expect(Math.abs((await box(field)).height - oneLine)).toBeLessThan(1),
        );
      }));

    test("Up in the empty field recalls the last sent message and Down takes it back", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await page.keyboard.press("ArrowUp");
        await eventually(async () => expect(await fixture.composer().inputValue()).toBe(SENT));
        await page.keyboard.press("ArrowDown");
        await eventually(async () => expect(await fixture.composer().inputValue()).toBe(""));
        // Once edited, the arrows move the caret again.
        await page.keyboard.press("ArrowUp");
        await eventually(async () => expect(await fixture.composer().inputValue()).toBe(SENT));
        await page.keyboard.type("!");
        await page.keyboard.press("ArrowDown");
        expect(await fixture.composer().inputValue()).toBe(`${SENT}!`);
      }));

    test("moves and resizes a pen stroke, then sends it at its original thickness without handles", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        const data = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 320;
          canvas.height = 200;
          return canvas.toDataURL().split(",")[1] ?? "";
        });
        await dragFiles(fixture, [{ name: "test.png", type: "image/png", base64: data }], "drop");
        const press = (name: string) =>
          fixture.press(page.getByRole("button", { name, exact: true }));
        await press("첨부한 이미지 보기");
        await press("그리기");
        const canvas = page.locator("dialog canvas, [role=dialog] canvas");
        await canvas.waitFor();
        expect(
          await page.getByRole("button", { name: "펜", exact: true }).getAttribute("aria-pressed"),
        ).toBe("true");
        const { x, y, width, height } = await box(canvas);
        const draw = async () => {
          await page.mouse.move(x + width / 4, y + height / 2);
          await page.mouse.down();
          await page.mouse.move(x + (3 * width) / 4, y + height / 2, { steps: 5 });
          await page.mouse.up();
        };
        await draw();
        await press("마지막 편집 실행 취소");
        expect(await page.getByRole("button", { name: "편집 적용" }).isDisabled()).toBe(true);
        await press("그리기 색상");
        await press("파랑");
        await draw();
        const thickness = await canvas.evaluate((c: HTMLCanvasElement) =>
          Array.from(c.getContext("2d")?.getImageData(160, 97, 1, 6).data ?? []),
        );
        const pointer = page.getByRole("button", { name: "그림 선택 및 이동" });
        const before = await box(pointer);
        await press("그림 선택 및 이동");
        expect((await box(pointer)).x).toEqual(before.x);
        const drag = async (a: number, b: number, c: number, d: number) => {
          const rect = await box(canvas);
          await page.mouse.move(rect.x + a, rect.y + b);
          await page.mouse.down();
          await page.mouse.move(rect.x + c, rect.y + d, { steps: 5 });
          await page.mouse.up();
        };
        await drag(160, 100, 160, 130);
        await drag(251, 141, 180, 141);
        await press("마지막 편집 실행 취소");
        await drag(251, 141, 196, 141);
        // Delete the lower stroke, then undo. Red must still cover blue at the crossing.
        await press("펜");
        await press("그리기 색상");
        await press("빨강");
        await drag(120, 40, 120, 170);
        await press("그림 선택 및 이동");
        const trash = page.getByRole("button", { name: "선택한 그림 삭제" });
        const pixel = (x: number, y: number) =>
          canvas.evaluate(
            (c: HTMLCanvasElement, { x, y }) =>
              Array.from(c.getContext("2d")?.getImageData(x, y, 1, 1).data ?? []),
            { x, y },
          );
        expect(await trash.count()).toBe(0);
        await drag(160, 130, 160, 130);
        await press("선택한 그림 삭제");
        expect(await trash.count()).toBe(0);
        expect(await pixel(160, 130)).toEqual([0, 0, 0, 0]);
        await press("마지막 편집 실행 취소");
        expect(await pixel(120, 130)).toEqual([255, 56, 56, 255]);
        await drag(120, 60, 120, 60);
        await page.keyboard.press("Delete");
        expect(await pixel(120, 60)).toEqual([0, 0, 0, 0]);
        await press("마지막 편집 실행 취소");
        await page.keyboard.press("Backspace");
        expect(await pixel(120, 60)).toEqual([0, 0, 0, 0]);
        await drag(160, 130, 160, 130);
        await press("편집 적용");
        await canvas.waitFor({ state: "hidden" });
        await press("이미지 닫기");
        await type(fixture, "check");
        await press(SEND);
        const sent = await eventually(async () => {
          const [send] = await fixture.sends();
          if (!send) throw new Error("No send");
          return send;
        });
        const images = (sent.args as [{ images: { data: string }[] }])[0].images;
        expect(images).toHaveLength(1);
        const result = await page.evaluate(async (bytes) => {
          const image = new Image();
          image.src = `data:image/png;base64,${bytes}`;
          await image.decode();
          const c = document.createElement("canvas").getContext("2d");
          c?.drawImage(image, 0, 0);
          return [
            image.width,
            image.height,
            ...Array.from(c?.getImageData(160, 127, 1, 6).data ?? []),
            c?.getImageData(160, 100, 1, 1).data[3],
            c?.getImageData(220, 130, 1, 1).data[3],
            c?.getImageData(160, 118, 1, 1).data[3],
            c?.getImageData(160, 141, 1, 1).data[3],
          ];
        }, images[0]?.data);
        expect(thickness.slice(12, 16)).toEqual([22, 131, 255, 255]);
        expect(result).toEqual([320, 200, ...thickness, 0, 0, 0, 0]);
      }));

    if (profile.name === "phone")
      test("draft viewer and crop handles stay clear of edge-to-edge system bars", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await page.setViewportSize({ width: 468, height: 740 });
          const session = await page.context().newCDPSession(page);
          await session.send("Emulation.setSafeAreaInsetsOverride", {
            insets: { top: 42, bottom: 24 },
          });
          const data = await page.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = 1248;
            canvas.height = 1972;
            return canvas.toDataURL().split(",")[1] ?? "";
          });
          await dragFiles(
            fixture,
            [{ name: "phone.png", type: "image/png", base64: data }],
            "drop",
          );
          const press = (name: string) =>
            fixture.press(page.getByRole("button", { name, exact: true }));
          await press("첨부한 이미지 보기");
          const viewer = page.getByRole("dialog");
          const edit = viewer.getByRole("button", { name: "그리기" });
          await edit.waitFor();
          expect(await viewer.getByRole("button", { name: "자르기 및 회전" }).count()).toBe(1);
          const picture = await box(viewer.getByTestId("attachment-lightbox-canvas"));
          expect(picture.y).toBeGreaterThanOrEqual(42);
          const controls = await box(edit);
          expect(controls.y + controls.height).toBeLessThanOrEqual(740 - 24);
          await press("자르기 및 회전");
          const canvas = viewer.locator("canvas");
          await canvas.waitFor();
          expect((await box(canvas)).y).toBeGreaterThanOrEqual(42);
          const apply = await box(viewer.getByRole("button", { name: "편집 적용" }));
          expect(apply.y + apply.height).toBeLessThanOrEqual(740 - 24);
          await session.send("Emulation.setSafeAreaInsetsOverride", {
            insets: { top: 0, bottom: 0, left: 48, right: 24 },
          });
          await eventually(async () => {
            const area = await box(canvas);
            expect(area.x).toBeGreaterThanOrEqual(48);
            expect(area.x + area.width).toBeLessThanOrEqual(468 - 24);
          });
        }));

    test("the viewer keeps controls legible on hover and crops draft pixels without guides", () =>
      withFixture(
        profile,
        "reasoning",
        async (fixture) => {
          const { page } = fixture;
          const data = await page.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = 320;
            canvas.height = 200;
            const ctx = canvas.getContext("2d");
            if (!ctx) throw new Error("No canvas");
            ctx.fillStyle = "#0066cc";
            ctx.fillRect(80, 50, 160, 100);
            ctx.fillStyle = "#ffcc00";
            ctx.fillRect(85, 55, 10, 10);
            return canvas.toDataURL().split(",")[1] ?? "";
          });
          await dragFiles(fixture, [{ name: "crop.png", type: "image/png", base64: data }], "drop");
          const press = (name: string) =>
            fixture.press(page.getByRole("button", { name, exact: true }));
          await press("첨부한 이미지 보기");
          const pencil = page.getByRole("button", { name: "그리기" });
          await pencil.waitFor();
          const contrast = () =>
            pencil.evaluate((button) => {
              const bar = button.closest('[data-testid="zoomable-viewport-toolbar"]');
              if (!bar) throw new Error("Missing toolbar");
              const ctx = document.createElement("canvas").getContext("2d");
              if (!ctx) throw new Error("No canvas");
              const luminance = (color: string) => {
                ctx.clearRect(0, 0, 1, 1);
                ctx.fillStyle = color;
                ctx.fillRect(0, 0, 1, 1);
                const rgba = ctx.getImageData(0, 0, 1, 1).data;
                if (rgba[3] !== 255) throw new Error("Expected opaque color");
                const [r = 0, g = 0, b = 0] = Array.from(rgba, (v) => (v / 255) ** 2.2);
                return 0.2126 * r + 0.7152 * g + 0.0722 * b;
              };
              const ink = luminance(getComputedStyle(button).color);
              const surface = luminance(getComputedStyle(bar).backgroundColor);
              return (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05);
            });
          expect(await contrast()).toBeGreaterThan(4.5);
          await pencil.hover();
          expect(await contrast()).toBeGreaterThan(4.5);
          await press("자르기 및 회전");
          const canvas = page.locator("dialog canvas, [role=dialog] canvas");
          await canvas.waitFor();
          async function drag(a: number, b: number, c: number, d: number) {
            const { x, y } = await box(canvas);
            await page.mouse.move(x + a, y + b);
            await page.mouse.down();
            await page.mouse.move(x + c, y + d, { steps: 4 });
            await page.mouse.up();
          }
          expect(await page.getByRole("button", { name: "펜", exact: true }).count()).toBe(0);
          await press("자르기 비율");
          await press("1:1");
          await page.getByText("200 × 200", { exact: true }).waitFor();
          await press("자르기 및 회전 초기화");
          await page.getByText("320 × 200", { exact: true }).waitFor();
          await drag(240, 150, 80, 50);
          await drag(240, 150, 260, 160);
          await drag(150, 100, 160, 110);
          await page.getByText("180 × 110", { exact: true }).waitFor();
          await press("마지막 편집 실행 취소");
          await press("마지막 편집 실행 취소");
          await press("편집 적용");
          await press("그리기");
          await press("화살표");
          expect(
            await page.getByRole("button", { name: "자르기 및 회전", exact: true }).count(),
          ).toBe(0);
          expect(await canvas.evaluate((c: HTMLCanvasElement) => [c.width, c.height])).toEqual([
            160, 100,
          ]);
          await drag(20, 50, 140, 50);
          await press("사각형");
          await drag(35, 25, 125, 75);
          await press("그림 선택 및 이동");
          await drag(80, 25, 80, 25);
          const rotation = page.getByRole("button", { name: "그림 회전", exact: true });
          const selection = page.getByTestId("drawing-selection");
          const corners = page.getByTestId("drawing-corner");
          const zones = page.getByTestId("drawing-rotation-zone");
          expect(await corners.count()).toBe(4);
          expect(await rotation.count()).toBe(profile.touch ? 1 : 0);
          expect(await zones.count()).toBe(profile.touch ? 0 : 4);
          const initial = await box(selection);
          const handle = await box(profile.touch ? rotation : zones.first());
          if (profile.touch) expect(handle.y).toBeGreaterThan(initial.y + initial.height);
          else {
            await zones.first().hover();
            expect(await zones.first().evaluate((node) => getComputedStyle(node).cursor)).toContain(
              "url(",
            );
          }
          const cornerCenters = async () =>
            corners.evaluateAll((nodes) =>
              nodes.map((node) => {
                const r = node.getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
              }),
            );
          const original = await cornerCenters();
          const area = await box(canvas);
          const sx = handle.x + handle.width / 2 - area.x,
            sy = handle.y + handle.height / 2 - area.y;
          const dx = sx - 80,
            dy = sy - 50;
          // Drag through 45 degrees about the mark center, leaving the arrow and source fixed.
          await drag(sx, sy, 80 + (dx - dy) * Math.SQRT1_2, 50 + (dx + dy) * Math.SQRT1_2);
          const rotated = await cornerCenters();
          const cx = initial.x + initial.width / 2,
            cy = initial.y + initial.height / 2;
          for (const [i, corner] of original.entries()) {
            const px = corner.x - cx,
              py = corner.y - cy;
            expect(rotated[i]?.x).toBeCloseTo(cx + (px - py) * Math.SQRT1_2, 0);
            expect(rotated[i]?.y).toBeCloseTo(cy + (px + py) * Math.SQRT1_2, 0);
          }
          const sample = async (x: number, y: number) =>
            canvas.evaluate(
              (c: HTMLCanvasElement, { x, y }) =>
                Array.from(c.getContext("2d")?.getImageData(x, y, 1, 1).data ?? []),
              { x, y },
            );
          const red = [255, 56, 56, 255],
            blue = [0, 102, 204, 255];
          expect(await sample(97, 32)).toEqual(red);
          expect(await sample(80, 25)).toEqual(blue);
          expect(await sample(80, 50)).toEqual(red);
          const [moving, , fixed] = rotated;
          if (!moving || !fixed) throw new Error("Missing corners");
          await drag(
            moving.x - area.x,
            moving.y - area.y,
            moving.x - area.x - 20,
            moving.y - area.y - 6,
          );
          const scaled = await cornerCenters();
          expect(scaled[2]?.x).toBeCloseTo(fixed.x, 0);
          expect(scaled[2]?.y).toBeCloseTo(fixed.y, 0);
          expect(scaled[0]?.x).toBeLessThan(moving.x - 10);
          await press("마지막 편집 실행 취소");
          expect(await sample(97, 32)).toEqual(red);
          await press("마지막 편집 실행 취소");
          expect(await sample(80, 25)).toEqual(red);
          await press("편집 적용");
          await press("자르기 및 회전");
          await press("이미지 전체 반시계 방향 90도 회전");
          await page.getByText("100 × 160", { exact: true }).waitFor();
          await press("편집 취소");
          await press("자르기 및 회전");
          await page.getByText("160 × 100", { exact: true }).waitFor();
          const turn = () => press("이미지 전체 시계 방향 90도 회전");
          await turn();
          await page.getByText("100 × 160", { exact: true }).waitFor();
          await press("마지막 편집 실행 취소");
          await page.getByText("160 × 100", { exact: true }).waitFor();
          await turn();
          await press("편집 적용");
          await canvas.waitFor({ state: "hidden" });
          await press("그리기");
          await press("그림 선택 및 이동");
          await drag(50, 80, 50, 80);
          await press("선택한 그림 삭제");
          await press("편집 취소");
          await press("이미지 닫기");
          await type(fixture, "crop");
          await press(SEND);
          const sent = await eventually(async () => {
            const [send] = await fixture.sends();
            if (!send) throw new Error("No send");
            return send;
          });
          const images = (sent.args as [{ images: { data: string }[] }])[0].images;
          expect(images).toHaveLength(1);
          expect(
            await page.evaluate(async (bytes) => {
              const image = new Image();
              image.src = `data:image/png;base64,${bytes}`;
              await image.decode();
              const ctx = document.createElement("canvas").getContext("2d");
              ctx?.drawImage(image, 0, 0);
              return [
                image.width,
                image.height,
                ...Array.from(ctx?.getImageData(0, 0, 1, 1).data ?? []),
                ...Array.from(ctx?.getImageData(50, 80, 1, 1).data ?? []),
                ...Array.from(ctx?.getImageData(90, 10, 1, 1).data ?? []),
              ];
            }, images[0]?.data),
          ).toEqual([100, 160, 0, 102, 204, 255, 255, 56, 56, 255, 255, 204, 0, 255]);
        },
        { colorScheme: profile.name === "tablet" ? "dark" : "light" },
      ));

    test("a pasted image becomes an image attachment", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await fixture.composer().evaluate((field, data) => {
          const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], "붙인 화면.png", { type: "image/png" }));
          field.dispatchEvent(
            new ClipboardEvent("paste", {
              bubbles: true,
              cancelable: true,
              clipboardData: transfer,
            }),
          );
        }, PNG);
        await page.getByRole("button", { name: "첨부한 이미지 보기" }).waitFor();
        expect(await fixture.composer().inputValue()).toBe("");
      }));

    test("the attachment menu picks several images, or several files of any kind", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        for (const [item, accepts] of [
          ["이미지 추가", "image/"],
          ["파일 업로드", null],
        ] as const) {
          await fixture.press(page.getByRole("button", { name: ATTACH }));
          const entry = page.getByRole("menuitem", { name: item });
          await entry.waitFor();
          await fixture.settled(entry);
          const chooser = await fixture.fileChooser(() => fixture.press(entry));
          expect(chooser.isMultiple()).toBe(true);
          const accept = await chooser.element().getAttribute("accept");
          if (accepts) expect(accept).toContain(accepts);
          else expect(accept ?? "").toBe("");
          await chooser.setFiles([]);
          await entry.waitFor({ state: "detached" });
        }
      }));

    test("an attachment's remove button is in reach on every profile, touch screens included", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: ATTACH }));
        const upload = page.getByRole("menuitem", { name: "파일 업로드" });
        await upload.waitFor();
        await fixture.settled(upload);
        const chooser = await fixture.fileChooser(() => fixture.press(upload));
        await chooser.setFiles({
          name: "지울 메모.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("memo\n"),
        });
        const pill = page.getByRole("button", { name: "지울 메모.txt" });
        await pill.waitFor();
        const remove = page.getByRole("button", { name: "파일 첨부 해제" });
        // A mouse points at the pill first; a touch screen has nothing to point with.
        if (!fixture.touch) await pill.hover();
        expect(await drawnOpacity(remove)).toBe(1);
        expect(await fixture.hittable(remove)).toBe(true);
        await fixture.press(remove);
        await pill.waitFor({ state: "detached" });
      }));

    if (profile.name !== "phone")
      test("files dragged over the Pane show where to drop them, and dropped ones attach", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const hint = page.getByText(DROP_HINT);
          expect(await drawnOpacity(hint)).toBe(0);
          const files = [
            { name: "끌어온 메모.txt", type: "text/plain", base64: btoa("memo\n") },
            { name: "끌어온 화면.png", type: "image/png", base64: PNG },
          ];
          await dragFiles(fixture, files, "enter");
          await eventually(async () => expect(await drawnOpacity(hint)).toBe(1));
          await dragFiles(fixture, files, "drop");
          await eventually(async () => expect(await drawnOpacity(hint)).toBe(0));
          await page.getByRole("button", { name: "끌어온 메모.txt" }).waitFor();
          await page.getByRole("button", { name: "첨부한 이미지 보기" }).waitFor();
          // The image attaches as an image only, not also as an uploaded file.
          expect(await page.getByRole("button", { name: "끌어온 화면.png" }).count()).toBe(0);
          expect(await fixture.protocol("uploadStart")).toEqual([]);
          await fixture.press(page.getByRole("button", { name: "메시지 보내기" }));
          await eventually(async () => expect((await fixture.sends()).length).toBe(1));
          const uploads = (await fixture.protocol("uploadStart")).map(
            (upload) => (upload.attachment as { name: string }).name,
          );
          expect(uploads).toEqual(["끌어온 메모.txt"]);
        }));

    if (profile.name === "desktop")
      test("a large file can be cancelled and sent again from the draft", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const file = { name: "session.m4a", type: "audio/mp4", size: 51 * 1024 * 1024 };
          await dragFiles(fixture, [file], "enter");
          await dragFiles(fixture, [file], "drop");
          const pill = page.getByRole("button", { name: file.name });
          await pill.waitFor();
          const send = page.getByRole("button", { name: SEND });
          await fixture.press(send);
          const status = page.getByRole("status").filter({ hasText: file.name });
          await status.waitFor();
          await page.getByRole("button", { name: "취소", exact: true }).click();
          await status.waitFor({ state: "detached" });
          await pill.waitFor();
          expect(await fixture.sends()).toEqual([]);
          await fixture.press(send);
          await eventually(async () => expect(await fixture.sends()).toHaveLength(1), 20000);
          const uploads = await fixture.protocol("uploadStart");
          expect(uploads.at(-1)?.attachment).toMatchObject({ name: file.name, size: file.size });
          await pill.waitFor({ state: "detached" });
        }));

    // Stoa: an image its agent does not take is converted on this device before it is sent;
    // headless Chromium cannot decode HEIC, so this goes through libheif's WASM (patch 0037).
    if (profile.name === "desktop")
      test("a HEIC photo for an agent that does not take HEIC is sent as a JPEG", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await dragFiles(
            fixture,
            [{ name: "사진.heic", type: "image/heic", base64: HEIC }],
            "drop",
          );
          await page
            .getByRole("button", { name: "첨부한 이미지 보기, HEIC을(를) JPEG(으)로 바꿔 보냄" })
            .waitFor({ timeout: 30_000 });
          await fixture.press(fixture.composer());
          await page.keyboard.type("사진");
          await page.keyboard.press("Enter");
          const sent = await eventually(async () => {
            const [send] = await fixture.sends();
            if (!send) throw new Error("Nothing was sent yet");
            return send;
          });
          const images = (sent.args as [{ images: { mimeType: string; data: string }[] }])[0]
            .images;
          expect(images.map((image) => image.mimeType)).toEqual(["image/jpeg"]);
          expect(images[0]?.data.startsWith("/9j/")).toBe(true);
        }));

    // Stoa: the converted image replaces the attached one and is removed the same way (0037).
    test("a converted image is removed like any attached image", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await dragFiles(fixture, [{ name: "사진.heic", type: "image/heic", base64: HEIC }], "drop");
        const converted = page.getByRole("button", {
          name: "첨부한 이미지 보기, HEIC을(를) JPEG(으)로 바꿔 보냄",
        });
        await converted.waitFor({ timeout: 30_000 });
        if (!fixture.touch) await converted.hover();
        await fixture.press(page.getByRole("button", { name: "이미지 첨부 해제" }));
        await converted.waitFor({ state: "detached" });
        expect(await page.getByRole("button", { name: /^첨부한 이미지 보기/ }).count()).toBe(0);
      }));

    test("the arrows move through the suggestions, Enter and Tab take one, and Escape closes a command's", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        const paths = ["src/config.ts", "src/keyboard.ts"];
        const suggest = async () => {
          await fixture.composer().fill("");
          await page.keyboard.type("@src/");
          for (const path of paths) await page.getByText(path, { exact: true }).waitFor();
        };
        const taken = async () =>
          eventually(async () => {
            const value = await fixture.composer().inputValue();
            const path = paths.find((candidate) => value.includes(candidate));
            if (!path) throw new Error(`No path in "${value}"`);
            return path;
          });
        await fixture.press(fixture.composer());
        await suggest();
        // Enter takes the suggestion instead of sending.
        await page.keyboard.press("Enter");
        const first = await taken();
        expect(await fixture.sends()).toEqual([]);
        await suggest();
        // The list may still refresh as the query settles, which moves the choice back to the first.
        await fixture.settled(page.getByTestId("composer-autocomplete-popover"));
        await page.keyboard.press("ArrowUp");
        await eventually(async () =>
          expect(
            await page
              .getByText("src/keyboard.ts", { exact: true })
              .evaluate((element) => element.closest(".bg-interactive-selected") !== null),
          ).toBe(true),
        );
        await page.keyboard.press("Tab");
        expect(await taken()).not.toBe(first);
        await fixture.composer().fill("");
        await page.keyboard.type("/");
        const review = page.getByLabel(/^\/review/);
        await review.waitFor();
        // Escape closes the suggestions of a command still being named and keeps what was typed;
        // typing on opens them again.
        await page.keyboard.press("Escape");
        await review.waitFor({ state: "detached" });
        expect(await fixture.composer().inputValue()).toBe("/");
        await page.keyboard.type("re");
        await review.waitFor();
        expect(await fixture.composer().inputValue()).toBe("/re");
      }));

    if (profile.name !== "phone")
      test("the composer focus hint follows the pointer, focus and draft state", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const hint = page.getByText(/^(⌘|Ctrl)\s*\+?\s*L로 입력란에 포커스$/);
          const field = fixture.composer();
          const message = page.getByText(SENT);
          await fixture.press(message);
          await hint.waitFor({ state: profile.touch ? "hidden" : "visible" });
          const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
          await page.keyboard.press(mac ? "Meta+l" : "Control+l");
          await eventually(async () =>
            expect(await field.evaluate((element) => element === document.activeElement)).toBe(
              true,
            ),
          );
          await hint.waitFor({ state: "hidden" });
          await field.fill("작성 중인 메시지");
          await field.blur();
          await hint.waitFor({ state: "hidden" });
          await field.fill("");
          await field.blur();
          await hint.waitFor({ state: profile.touch ? "hidden" : "visible" });
        }));

    if (profile.name === "desktop") {
      test("the send button names its key in a tooltip above it", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await type(fixture, "보낼 말");
          const send = page.getByRole("button", { name: SEND });
          await send.hover();
          const tooltip = page.getByRole("tooltip");
          await eventually(async () =>
            expect(await tooltip.textContent()).toMatch(/^메시지 보내기/),
          );
          expect(await tooltip.textContent()).toContain("⏎");
          await fixture.settled(tooltip);
          expect((await box(tooltip)).y + (await box(tooltip)).height).toBeLessThanOrEqual(
            (await box(send)).y,
          );
        }));

      test("a queued message goes back to the field to be edited", () =>
        withFixture(profile, "running", async (fixture) => {
          const { page } = fixture;
          await type(fixture, "고칠 메시지");
          await page.keyboard.press("Control+Enter");
          const edit = page.getByRole("button", { name: "대기열의 메시지 수정" });
          await edit.waitFor();
          expect(await fixture.composer().inputValue()).toBe("");
          await edit.click();
          await eventually(async () =>
            expect(await fixture.composer().inputValue()).toBe("고칠 메시지"),
          );
          await edit.waitFor({ state: "detached" });
          expect(await fixture.sends()).toEqual([]);
        }));

      test("Escape in the field leaves the turn running until the stop button is pressed", () =>
        withFixture(profile, "running", async (fixture) => {
          await fixture.press(fixture.composer());
          await fixture.page.keyboard.press("Escape");
          expect(await fixture.protocol("cancel_agent_request")).toEqual([]);
          await fixture.press(fixture.page.getByRole("button", { name: "에이전트 중단" }));
          await fixture.request((request) => request.type === "cancel_agent_request", "cancel");
        }));
    }

    if (profile.name === "phone")
      test("Escape leaves the full-screen editor with the draft in place", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await typeLines(fixture, ["첫 줄", "둘째 줄", "셋째 줄"]);
          await fixture.press(page.getByRole("button", { name: "전체 화면", exact: true }));
          const exit = page.getByRole("button", { name: "전체 화면 종료" });
          await exit.waitFor();
          await page.keyboard.press("Escape");
          await exit.waitFor({ state: "detached" });
          expect(await fixture.composer().inputValue()).toBe("첫 줄\n둘째 줄\n셋째 줄");
        }));

    if (profile.touch) {
      test("with the keyboard open the field starts one line tall and its controls ride its last line", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const field = fixture.composer();
          await type(fixture, "한 줄");
          await fixture.openKeyboard();
          const attach = page.getByRole("button", { name: ATTACH });
          const send = page.getByRole("button", { name: SEND });
          const middle = (found: { y: number; height: number }) => found.y + found.height / 2;
          const lineHeight = await field.evaluate((element) =>
            Number.parseFloat(getComputedStyle(element).lineHeight),
          );
          await eventually(async () => {
            const line = await box(field);
            expect(Math.abs(line.height - lineHeight)).toBeLessThan(1);
            expect(Math.abs(middle(await box(attach)) - middle(line))).toBeLessThan(1.5);
            expect(Math.abs(middle(await box(send)) - middle(line))).toBeLessThan(1.5);
          });
          const [fieldBox, attachBox, sendBox] = await Promise.all([
            box(field),
            box(attach),
            box(send),
          ]);
          // They take the field's side bands, which its text keeps clear of.
          const [textStart, textEnd] = await field.evaluate((element) => {
            const style = getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            return [
              bounds.left + Number.parseFloat(style.paddingLeft),
              bounds.right - Number.parseFloat(style.paddingRight),
            ];
          });
          expect(attachBox.x + attachBox.width / 2).toBeLessThan(textStart);
          expect(sendBox.x + sendBox.width / 2).toBeGreaterThan(textEnd);
          expect(attachBox.x).toBeLessThan(fieldBox.x);
          expect(sendBox.x + sendBox.width).toBeGreaterThan(fieldBox.x + fieldBox.width);
          await typeLines(fixture, ["", "둘째 줄", "셋째 줄"]);
          await eventually(async () => {
            const lines = await box(field);
            expect(lines.height).toBeGreaterThan(lineHeight * 2.5);
            const last = lines.y + lines.height - lineHeight / 2;
            expect(Math.abs(middle(await box(attach)) - last)).toBeLessThan(1.5);
            expect(Math.abs(middle(await box(send)) - last)).toBeLessThan(1.5);
          });
          await fixture.closeKeyboard();
        }));

      test("the conversation keeps its end right above the composer as the keyboard folds and unfolds it", () =>
        withFixture(profile, "conversation", async (fixture) => {
          const { page } = fixture;
          const last = page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.");
          await last.waitFor();
          await fixture.press(fixture.composer());
          const settledGap = () =>
            eventually(async () => {
              const first = await gapAboveComposer(fixture, last);
              await Bun.sleep(400);
              const second = await gapAboveComposer(fixture, last);
              expect(Math.abs(first - second)).toBeLessThan(0.5);
              return second;
            });
          const before = await settledGap();
          expect(before).toBeGreaterThanOrEqual(0);
          await fixture.openKeyboard();
          const open = await settledGap();
          await fixture.closeKeyboard();
          const after = await settledGap();
          console.log(
            `${profile.name} gap above the composer: ${before} → ${open} (keyboard) → ${after}`,
          );
          for (const gap of [open, after]) expect(Math.abs(gap - before)).toBeLessThan(2);
        }));

      test("output streaming in with the keyboard open lands above the folded composer and stays there", () =>
        withFixture(profile, "conversation", async (fixture) => {
          const { page } = fixture;
          await page.getByText("남는 기기는 90일 동안 쓰지 않으면 지웁니다.").waitFor();
          await fixture.press(page.getByRole("button", { name: "작업 계속", exact: true }));
          await fixture.press(fixture.composer());
          await fixture.openKeyboard();
          const result = page.getByRole("button", { name: /^Shell printf fixture/ });
          // The fixture's control adds a tool call at the end, as a running turn does; the press
          // reaches it without taking the field's focus, so the keyboard stays.
          await page.getByRole("button", { name: "도구 결과", exact: true }).dispatchEvent("click");
          await result.waitFor();
          const settledGap = () =>
            eventually(async () => {
              const first = await gapAboveComposer(fixture, result);
              await Bun.sleep(400);
              const second = await gapAboveComposer(fixture, result);
              expect(Math.abs(first - second)).toBeLessThan(0.5);
              return second;
            });
          const open = await settledGap();
          expect(open).toBeGreaterThanOrEqual(0);
          await fixture.closeKeyboard();
          const after = await settledGap();
          console.log(`${profile.name} gap under streamed output: ${open} (keyboard) → ${after}`);
          expect(Math.abs(after - open)).toBeLessThan(2);
        }));

      if (profile.name === "phone")
        test("with the keyboard open the full-screen button waits for a field tall enough", () =>
          withFixture(profile, "reasoning", async (fixture) => {
            const { page } = fixture;
            const fullscreen = page.getByRole("button", { name: "전체 화면", exact: true });
            await typeLines(fixture, ["첫 줄", "둘째 줄", "셋째 줄"]);
            await fullscreen.waitFor();
            await fixture.openKeyboard();
            await fullscreen.waitFor({ state: "detached" });
            await typeLines(fixture, ["", "넷째 줄", "다섯째 줄"]);
            await fullscreen.waitFor();
            await fixture.closeKeyboard();
          }));
    }
  });
