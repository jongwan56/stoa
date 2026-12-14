import { describe, expect, test } from "bun:test";
import type { Dialog, Locator, Page } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";
import { backUntilGone, noRequest, pressPoint, requested, waitGone } from "./sheets-helpers";

/** A viewer's controls show while the pointer is over them, or once the image is touched. */
async function showViewerControls(fixture: Fixture, viewer: Locator, image: Locator) {
  const target = fixture.touch ? image : viewer.getByRole("button", { name: "확대" });
  // The viewer may still be settling into place as it opens.
  await fixture.settled(target);
  const box = await target.boundingBox();
  if (!box) throw new Error("The viewer has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (fixture.touch) await fixture.page.touchscreen.tap(x, y);
  else await fixture.page.mouse.move(x, y);
}

/** Opens the image state's sent image larger, and finds the viewer's image. */
async function openImage(fixture: Fixture) {
  const { page } = fixture;
  await fixture.press(page.getByRole("button", { name: "첨부한 이미지 보기" }));
  const viewer = page.getByRole("dialog");
  await viewer.waitFor();
  const image = viewer.getByRole("img", { name: "첨부한 이미지 보기" });
  await image.waitFor();
  // The image becomes zoomable once its size is known, and its toolbar appears with it.
  await viewer.getByRole("button", { name: "확대" }).waitFor({ state: "attached" });
  await fixture.settled(image);
  return { viewer, image };
}

/** Opens the markdown state's diagram full screen. */
async function openDiagram(fixture: Fixture) {
  const { page } = fixture;
  const diagram = page.getByRole("img", { name: "다이어그램", exact: true });
  await diagram.waitFor();
  await diagram.scrollIntoViewIfNeeded();
  const box = await diagram.boundingBox();
  if (!box) throw new Error("The diagram has no box");
  const corner = { position: { x: 8, y: box.height - 8 } };
  if (fixture.touch) await diagram.tap(corner);
  else await diagram.click(corner);
  await fixture.press(page.getByRole("button", { name: "전체 화면" }));
  const viewer = page.getByRole("dialog");
  const image = viewer.getByRole("img", { name: "다이어그램" });
  await image.waitFor();
  return { viewer, image };
}

/**
 * Answers the confirmation that `ask` makes the Pane ask, whether the browser asks it or the page
 * draws it, and returns its words.
 */
async function answerConfirmation(
  page: Page,
  ask: () => Promise<void>,
  answer: { accept: boolean; confirmLabel: string; cancelLabel: string },
) {
  // The browser's own question holds the page until it is answered, so it is answered at once.
  let asked: string | null = null;
  const handle = (dialog: Dialog) => {
    asked = dialog.message();
    void (answer.accept ? dialog.accept() : dialog.dismiss());
  };
  page.once("dialog", handle);
  const drawn = page.getByRole("alertdialog");
  try {
    await ask();
    await eventually(async () => {
      if (asked === null && !(await drawn.count())) throw new Error("Nothing asked");
    });
  } finally {
    page.off("dialog", handle);
  }
  if (asked !== null) return asked as string;
  const text = (await drawn.textContent()) ?? "";
  await drawn
    .getByRole("button", { name: answer.accept ? answer.confirmLabel : answer.cancelLabel })
    .click();
  await waitGone(drawn);
  return text;
}

/** Opens a file row's context menu and asks to delete the file. */
async function askDelete(fixture: Fixture, name: string) {
  const { page } = fixture;
  const row = page.getByText(name, { exact: true });
  const box = await row.boundingBox();
  if (!box) throw new Error(`${name} has no box`);
  await page.mouse.click(box.x + 10, box.y + box.height / 2, { button: "right" });
  await fixture.pressSettled(page.getByRole("menuitem", { name: "삭제" }));
}

const filesReady = { ready: ({ page }: Fixture) => page.getByText("sample.md", { exact: true }) };

for (const profile of selectedProfiles())
  describe(`${profile.name} viewers and dialogs`, () => {
    test("a sent image opens over the screen with its zoom controls", () =>
      withFixture(profile, "image", async (fixture) => {
        const { page } = fixture;
        const { viewer, image } = await openImage(fixture);
        await showViewerControls(fixture, viewer, image);
        const zoomIn = page.getByRole("button", { name: "확대" });
        const zoomOut = page.getByRole("button", { name: "축소" });
        const reset = page.getByRole("button", { name: "보기 초기화" });
        expect(await zoomOut.isDisabled()).toBe(true);
        expect(await reset.isDisabled()).toBe(true);
        await fixture.press(zoomIn);
        await eventually(async () => expect(await reset.isEnabled()).toBe(true));
        expect(await zoomOut.isEnabled()).toBe(true);
        await fixture.press(reset);
        await eventually(async () => expect(await reset.isDisabled()).toBe(true));
      }));

    if (!profile.touch)
      test("the wheel zooms a sent image and a double click fits it again", () =>
        withFixture(profile, "image", async (fixture) => {
          const { page } = fixture;
          const { image } = await openImage(fixture);
          await image.hover();
          const reset = page.getByRole("button", { name: "보기 초기화" });
          await page.mouse.wheel(0, -200);
          await eventually(async () => expect(await reset.isEnabled()).toBe(true));
          await image.dblclick();
          await eventually(async () => expect(await reset.isDisabled()).toBe(true));
        }));

    test("the image viewer closes by its close button, a press beside the image and Escape", () =>
      withFixture(profile, "image", async (fixture) => {
        const { page } = fixture;
        let { viewer, image } = await openImage(fixture);
        await showViewerControls(fixture, viewer, image);
        await fixture.press(page.getByRole("button", { name: "이미지 닫기" }).last());
        await waitGone(viewer);
        ({ viewer } = await openImage(fixture));
        await pressPoint(fixture, 4, profile.height / 2);
        await waitGone(viewer);
        ({ viewer } = await openImage(fixture));
        await page.keyboard.press("Escape");
        await waitGone(viewer);
      }));

    test("Back closes the image viewer", () =>
      withFixture(profile, "image", async (fixture) => {
        const { viewer } = await openImage(fixture);
        await backUntilGone(fixture.page, viewer);
      }));

    test("a diagram opens full screen with its zoom controls and closes by its button or Escape", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        let { viewer, image } = await openDiagram(fixture);
        await showViewerControls(fixture, viewer, image);
        const reset = viewer.getByRole("button", { name: "보기 초기화" });
        expect(await reset.isDisabled()).toBe(true);
        await fixture.press(viewer.getByRole("button", { name: "확대" }));
        await eventually(async () => expect(await reset.isEnabled()).toBe(true));
        await fixture.press(viewer.getByRole("button", { name: "닫기" }));
        await waitGone(viewer);
        ({ viewer } = await openDiagram(fixture));
        await page.keyboard.press("Escape");
        await waitGone(viewer);
      }));

    test("deleting a file asks first, names the file, and deletes only when confirmed", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const labels = { confirmLabel: "삭제", cancelLabel: "취소" };
          const question = await answerConfirmation(
            fixture.page,
            () => askDelete(fixture, "sample.md"),
            {
              ...labels,
              accept: false,
            },
          );
          expect(question).toContain("파일을 삭제할까요?");
          expect(question).toContain("“sample.md”을 삭제하면 디스크에서 영구 제거됩니다.");
          await noRequest(fixture, "fs.entry.delete.request");
          await answerConfirmation(fixture.page, () => askDelete(fixture, "sample.md"), {
            ...labels,
            accept: true,
          });
          const request = await requested(fixture, "fs.entry.delete.request");
          expect(request.path).toBe("sample.md");
        },
        filesReady,
      ));

    test("/ suggestions open above the composer, inside the Pane", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await page.keyboard.type("/");
        const review = page.getByLabel(/^\/review/);
        await review.waitFor();
        await fixture.settled(review);
        const [option, composer, pane] = await Promise.all([
          review.boundingBox(),
          fixture.composer().boundingBox(),
          page.locator("[data-agent-root]").boundingBox(),
        ]);
        if (!option || !composer || !pane) throw new Error("Missing a box");
        expect(option.y + option.height).toBeLessThanOrEqual(composer.y);
        expect(option.x).toBeGreaterThanOrEqual(pane.x);
        expect(option.x + option.width).toBeLessThanOrEqual(pane.x + pane.width);
        expect(await fixture.hittable(review)).toBe(true);
      }));
  });
