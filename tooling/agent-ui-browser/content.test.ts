import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** A computed style of the element `locator` finds. */
const computed = (locator: Locator, property: string) =>
  locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** The red, green and blue of a computed background, or null where it is transparent. */
async function background(locator: Locator) {
  const value = await computed(locator, "background-color");
  const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
  return a === 0 ? null : { r, g, b };
}

/** The first background, from the element `locator` finds outwards, that is not transparent. */
const tint = (locator: Locator) =>
  locator.evaluate((element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const [r = 0, g = 0, b = 0, a = 1] = (
        getComputedStyle(node).backgroundColor.match(/[\d.]+/g) ?? []
      ).map(Number);
      if (a !== 0) return { r, g, b };
    }
    return null;
  });

/** The boxes of the elements `first` and `second` find, as one frame draws them, or null for one
 * that draws no box. Read apart, the two can come from different frames: the conversation keeps
 * its end in view, so when the code font arrives late and a code block below wraps onto another
 * line, everything above moves up between the reads. */
async function boxesTogether(first: Locator, second: Locator) {
  const other = await second.elementHandle();
  try {
    return await first.evaluate(
      (element, otherElement) =>
        [element, otherElement].map((node) =>
          node.getClientRects().length ? (node.getBoundingClientRect().toJSON() as DOMRect) : null,
        ),
      other,
    );
  } finally {
    await other.dispose();
  }
}

/** Whether the page itself scrolls sideways; wide content should scroll inside its surface. */
const pageScrollsSideways = (page: Page) =>
  page.evaluate(() => {
    const root = document.scrollingElement;
    return root ? root.scrollWidth > root.clientWidth : false;
  });

/** Whether the nearest ancestor of the element `locator` finds that scrolls sideways holds
 * more than it shows, so the element can be scrolled to inside that surface. */
const scrollsInside = (locator: Locator) =>
  locator.evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowX;
      if (overflow === "auto" || overflow === "scroll") return node.scrollWidth > node.clientWidth;
    }
    return false;
  });

/** Selects the answer's text from `from` to the end of `to` and copies it as the user's copy
 * shortcut does, returning what the clipboard then holds. */
async function copyAnswer(fixture: Fixture, from: string, to: string) {
  const answer = fixture.page
    .getByRole("article")
    .filter({ hasText: from })
    .filter({ hasText: to })
    .last();
  await answer.waitFor();
  const copied = await answer.evaluate(
    (root, [start, end]) => {
      const text = (value: string) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode())
          if (node.textContent?.includes(value)) return node;
        throw new Error(`The answer has no ${value}`);
      };
      const first = text(start);
      const last = text(end);
      const range = document.createRange();
      range.setStart(first, first.textContent?.indexOf(start) ?? 0);
      range.setEnd(last, (last.textContent?.indexOf(end) ?? 0) + end.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return document.execCommand("copy");
    },
    [from, to] as const,
  );
  expect(copied).toBe(true);
  return fixture.page.evaluate(() => navigator.clipboard.readText());
}

/** Opens the code state's finished turn, which the original folds into a summary row. */
async function openCodeTurn(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: /파일 \d+개 변경/ }));
  await fixture.page.getByRole("button", { name: "Read src/routes.ts" }).waitFor();
}

/** Opens a tool call's details: in place, or in a sheet on the phone. */
async function openCall(fixture: Fixture, name: string) {
  await fixture.press(fixture.page.getByRole("button", { name }));
}

const LONG_PATH = `"/v1/${"notifications/".repeat(12)}deliver"`;

for (const profile of selectedProfiles())
  describe(`${profile.name} answer content`, () => {
    test("a visualization appears in the answer and its script cannot reach the app", () =>
      withFixture(profile, "inline-visualization", async ({ page }) => {
        const answer = page.getByTestId("assistant-message");
        const chart = answer
          .frameLocator('iframe[title="시각화"]')
          .frameLocator('iframe[sandbox="allow-scripts"]');
        await chart.getByRole("heading", { name: "전환율 시각화" }).waitFor();
        await chart.getByRole("button", { name: "값 표시" }).click();
        await chart.getByText("35.7%", { exact: true }).waitFor();
        await answer.getByText("시각화를 표시할 수 없습니다.", { exact: true }).waitFor();
        expect(await answer.locator("iframe").count()).toBe(1);
        expect(await answer.innerText()).not.toContain("/fixture/preview/chart.html");
        expect(await answer.innerText()).toContain("/fixture/preview/example.html");
      }));

    test("an answer shows its headings, emphasis, strikes and line breaks", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        await page.getByRole("heading", { name: "알림 설계", level: 1 }).waitFor();
        await page.getByRole("heading", { name: "전달 순서", level: 3 }).waitFor();
        await page.getByRole("heading", { name: "참고 사항", level: 6 }).waitFor();
        expect(await page.getByRole("strong").allInnerTexts()).toEqual(["굵게", "설정(필수)"]);
        expect(await page.getByRole("emphasis").allInnerTexts()).toEqual(["기울임"]);
        for (const struck of ["두 물결 취소", "한 물결 취소"])
          expect(
            await computed(page.getByText(struck, { exact: true }), "text-decoration-line"),
          ).toBe("line-through");
        // Ranges keep their tildes, and a single line break stays a line break.
        const paragraph = page.getByText(/^문단은/);
        expect(await paragraph.innerText()).toContain(
          "확인하세요.\n월~금 오전 9~오후 6시에 100~200건을 처리합니다.",
        );
        await page.getByText("deliver()", { exact: true }).waitFor();
      }));

    test("lists keep their numbering and nesting, and task items show what is done, named in Korean", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        const steps = page.getByRole("list").filter({ hasText: "셋째 단계부터" }).first();
        expect(await steps.evaluate((list) => list.getAttribute("start"))).toBe("3");
        const fourth = steps.getByRole("listitem").filter({ hasText: "넷째 단계입니다." });
        await fourth
          .getByRole("list")
          .getByRole("listitem")
          .filter({ hasText: "넷째 단계의 하위 항목입니다." })
          .waitFor();
        const done = page.getByRole("checkbox", { name: "할 일: 끝난 작업" });
        const open = page.getByRole("checkbox", { name: "할 일: 남은 작업" });
        expect(await done.isChecked()).toBe(true);
        expect(await open.isChecked()).toBe(false);
        expect(await done.isDisabled()).toBe(true);
        expect(await open.isDisabled()).toBe(true);
        expect(await done.evaluate((element) => element.tabIndex)).toBe(-1);
        expect(await open.evaluate((element) => element.tabIndex)).toBe(-1);
      }));

    test("notes and quotes show their words, a note under its title in Korean", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        for (const [title, words] of [
          ["참고", "알림은 기기마다 한 번만 보냅니다."],
          ["경고", "오래된 기기는 지웁니다."],
        ] as const) {
          const heading = page.getByText(title, { exact: true });
          const body = page.getByText(words, { exact: true });
          const [above, below] = await boxesTogether(heading, body);
          expect(above && below && above.y + above.height <= below.y).toBe(true);
        }
        await page.getByText("인용한 문장입니다.", { exact: true }).waitFor();
      }));

    test("a table keeps its header and each column's alignment", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        const table = page.getByRole("table");
        for (const name of ["왼쪽", "가운데", "오른쪽"])
          await table.getByRole("columnheader", { name }).waitFor();
        for (const [name, align] of [
          ["접수", "left"],
          ["확인", "center"],
          ["12ms", "right"],
        ] as const)
          expect(await computed(table.getByRole("cell", { name }), "text-align")).toBe(align);
        await page.getByRole("separator").first().waitFor();
      }));

    test("links: an authored link with its title, autolinks, www and bare URLs", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        const explicit = page.getByRole("link", { name: "명시 링크" });
        expect(await explicit.getAttribute("href")).toBe("https://example.com/explicit");
        if (!profile.touch) {
          await explicit.hover();
          await page
            .getByRole("tooltip", { name: "설명 제목 · https://example.com/explicit" })
            .waitFor();
        }
        for (const [name, href] of [
          ["https://example.com/auto", "https://example.com/auto"],
          ["www.example.org", "http://www.example.org"],
          // The sentence's period stays outside the link.
          ["https://example.com/bare", "https://example.com/bare"],
        ] as const)
          expect(await page.getByRole("link", { name, exact: true }).getAttribute("href")).toBe(
            href,
          );
      }));

    test("explicit device links ask before dispatch and parent paths open on the Host", () =>
      withFixture(profile, "markdown-elements", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("link", { name: "외부 앱" }));
        const dialog = page.getByRole("alertdialog");
        await dialog.getByText("slack://open").waitFor();
        await fixture.press(dialog.getByRole("button", { name: "취소" }));
        await fixture.press(page.getByRole("link", { name: "상위 폴더" }));
        await eventually(async () =>
          expect((await fixture.navigations()).map((navigation) => navigation.target)).toEqual([
            { kind: "file", path: "/reports/board.png" },
          ]),
        );
      }));

    test("a file path in inline code opens a file Pane", () =>
      withFixture(profile, "markdown-elements", async (fixture) => {
        await fixture.press(fixture.page.getByRole("link", { name: "/fixture/src/config.ts" }));
        await eventually(async () =>
          expect((await fixture.navigations()).map((navigation) => navigation.target)).toEqual([
            { kind: "file", path: "src/config.ts" },
          ]),
        );
      }));

    test("an image in an answer opens larger and closes", () =>
      withFixture(profile, "markdown-elements", async (fixture) => {
        const { page } = fixture;
        const image = page.getByRole("button", { name: "작은 그림" });
        await image.waitFor();
        await fixture.press(image);
        const viewer = page.getByRole("dialog");
        await viewer.waitFor();
        await page.keyboard.press("Escape");
        await viewer.waitFor({ state: "hidden" });
      }));

    test("Codex images are visible in folded history and replace the running call", () =>
      withFixture(profile, "generated-image", async (fixture) => {
        const { page } = fixture;
        const images = page.getByRole("button", { name: "생성된 이미지", exact: true });
        const summary = page.getByRole("button", { name: "셸 명령 1개 실행" });
        expect(await summary.getAttribute("aria-expanded")).toBe("false");
        await page.getByText("생성된 이미지 파일을 열 수 없습니다.", { exact: true }).waitFor();
        await eventually(async () => {
          expect(await images.count()).toBe(1);
          expect(
            await images.first().evaluate((image: HTMLImageElement) => image.naturalWidth),
          ).toBeGreaterThan(1);
        });
        await fixture.press(images.first());
        const viewer = page.getByRole("dialog");
        await viewer.waitFor();
        await page.keyboard.press("Escape");
        await viewer.waitFor({ state: "hidden" });

        await fixture.press(page.getByRole("button", { name: "이미지 생성 시작" }));
        const running = page.getByRole("button", { name: "이미지 생성", exact: true });
        await running.waitFor();
        await fixture.press(page.getByRole("button", { name: "이미지 생성 완료" }));
        await running.waitFor({ state: "hidden" });
        await eventually(async () => {
          expect(await images.count()).toBe(2);
          expect(
            await images.last().evaluate((image: HTMLImageElement) => image.naturalWidth),
          ).toBeGreaterThan(1);
        });
      }));

    test("a generated image copies as an image and downloads its original file", () =>
      withFixture(profile, "generated-image", async (fixture) => {
        const { page } = fixture;
        const image = page
          .getByRole("button", { name: "생성된 이미지", exact: true })
          .and(page.locator('img[src^="blob:"]'));
        await fixture.press(image);
        const viewer = page.getByRole("dialog");
        const content = viewer.getByRole("img", { name: "첨부한 이미지 보기" }).locator("img");
        await content.waitFor();
        const copy = viewer.getByRole("button", { name: "이미지 복사", exact: true });
        const save = viewer.getByRole("button", { name: "이미지 다운로드", exact: true });
        const original = await content.evaluate(async (element: HTMLImageElement) => ({
          width: element.naturalWidth,
          height: element.naturalHeight,
          bytes: Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
        }));
        // These controls can be pressed immediately, including before any touch on the image.
        await fixture.pressSettled(copy);
        await viewer.getByText("복사됨", { exact: true }).waitFor();
        const clipboard = await page.evaluate(async () => {
          const [item] = await navigator.clipboard.read();
          if (!item) throw new Error("Clipboard was empty");
          const bitmap = await createImageBitmap(await item.getType("image/png"));
          return { width: bitmap.width, height: bitmap.height };
        });
        expect(clipboard).toEqual({ width: original.width, height: original.height });

        const downloading = page.waitForEvent("download");
        await fixture.pressSettled(save);
        const downloaded = await downloading;
        expect(downloaded.suggestedFilename()).toBe("생성된 그림 #1%.png");
        const path = await downloaded.path();
        expect(Array.from(new Uint8Array(await Bun.file(path).arrayBuffer()))).toEqual(
          original.bytes,
        );
      }));

    if (profile.name === "desktop")
      test("the image viewer stays below Windows window controls", () =>
        withFixture(profile, "generated-image", async (fixture) => {
          const { page } = fixture;
          const image = page
            .getByRole("button", { name: "생성된 이미지", exact: true })
            .and(page.locator('img[src^="blob:"]'));
          const caption = { kind: "systemOverlay", height: 36 };
          await page.evaluate(({ kind, height }) => {
            const root = document.documentElement;
            root.dataset.nativePlatform = "windows";
            root.dataset.nativeWindowChrome = kind;
            root.style.setProperty("--native-caption-height", `${height}px`);
            // Win32 paints its caption above WebView2, beyond the page's own elements.
            const overlay = document.createElement("div");
            overlay.id = "test-windows-caption";
            overlay.style.cssText = `position: fixed; top: 0; right: 0; z-index: 100; height: ${height}px; width: 138px`;
            document.body.append(overlay);
          }, caption);

          await fixture.press(image);
          const viewer = page.getByRole("dialog");
          await fixture.settled(viewer);
          for (const label of ["이미지 복사", "이미지 다운로드", "이미지 닫기"]) {
            const action = viewer.getByRole("button", { name: label, exact: true });
            await action.waitFor();
            const box = await action.boundingBox();
            expect(box?.y).toBeGreaterThanOrEqual(caption.height);
            await eventually(async () => expect(await fixture.hittable(action)).toBe(true));
          }
        }));

    test("a code block highlights its code in the code font and scrolls to long line endings", () =>
      withFixture(profile, "markdown-elements", async ({ page }) => {
        const defLine = page.locator('[data-stoa-markdown-tag="code"] > div', {
          hasText: /def deliver/,
        });
        await defLine.waitFor();
        expect(await computed(defLine, "font-family")).toContain("Sarasa Term K Nerd Font");
        // Python's grammar is fetched the first time a block shows Python; until it arrives the
        // block draws its lines plain, and colors them once it has.
        const colors = await eventually(async () => {
          const found = await defLine.evaluate((element) => {
            const rootStyles = getComputedStyle(document.documentElement);
            const colorFor = (token: string): string | null => {
              const span = [...element.querySelectorAll("span")].find(
                (node) => node.textContent === token,
              );
              if (span) return getComputedStyle(span).color;
              const text = element.firstChild;
              if (!text || text.nodeType !== Node.TEXT_NODE) return null;
              const at = (text.textContent ?? "").indexOf(token);
              if (at < 0 || !("highlights" in CSS)) return null;
              for (const [name, highlight] of CSS.highlights.entries()) {
                if (!name.startsWith("syn-")) continue;
                for (const range of highlight) {
                  if (
                    range.startContainer === text &&
                    range.startOffset === at &&
                    range.endOffset === at + token.length
                  ) {
                    return rootStyles.getPropertyValue(`--syntax-${name.slice(4)}`).trim();
                  }
                }
              }
              return null;
            };
            return { keyword: colorFor("def"), name: colorFor("deliver") };
          });
          expect(found.keyword).toBeTruthy();
          expect(found.name).toBeTruthy();
          return found;
        });
        expect(colors.keyword).not.toBe(colors.name);
        const comment = page.locator('[data-stoa-markdown-tag="code"] > div', {
          hasText: /# 아주 긴 주석이/,
        });
        const horizontalReach = await comment.evaluate((element) => {
          const scroll = element.closest('[data-stoa-markdown-tag="code"]');
          if (!scroll) throw new Error("The code has no scrolling surface");
          const rightEdge = () => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getBoundingClientRect().right;
          };
          const before = rightEdge();
          scroll.scrollLeft = scroll.scrollWidth;
          return {
            traveled: scroll.scrollLeft,
            textMoved: before - rightEdge(),
            reachesEnd: rightEdge() <= scroll.getBoundingClientRect().right,
          };
        });
        expect(horizontalReach.traveled).toBeGreaterThan(0);
        expect(horizontalReach.textMoved).toBeCloseTo(horizontalReach.traveled, 1);
        expect(horizontalReach.reachesEnd).toBe(true);
        expect(await pageScrollsSideways(page)).toBe(false);
      }));

    test("a diagram shows its source in place, with a way back to the diagram", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const diagram = page.getByRole("img", { name: "다이어그램", exact: true });
        await diagram.waitFor();
        await diagram.scrollIntoViewIfNeeded();
        const box = await diagram.boundingBox();
        if (!box) throw new Error("The diagram has no box");
        const corner = { position: { x: 8, y: box.height - 8 } };
        if (fixture.touch) await diagram.tap(corner);
        else await diagram.click(corner);
        await fixture.press(page.getByRole("button", { name: "소스 보기" }));
        await page.getByText(/^flowchart LR/).waitFor();
        const back = page.getByRole("button", { name: "다이어그램 보기" });
        await fixture.press(back);
        await back.waitFor({ state: "detached" });
        await eventually(async () => expect(await diagram.isVisible()).toBe(true));
        expect(await page.getByText(/^flowchart LR/).count()).toBe(0);
      }));

    test("a diagram's source keeps its way back and its copy action apart", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const diagram = page.getByRole("img", { name: "다이어그램", exact: true });
        await diagram.waitFor();
        await diagram.scrollIntoViewIfNeeded();
        const box = await diagram.boundingBox();
        if (!box) throw new Error("The diagram has no box");
        const corner = { position: { x: 8, y: box.height - 8 } };
        if (fixture.touch) await diagram.tap(corner);
        else await diagram.click(corner);
        await fixture.press(page.getByRole("button", { name: "소스 보기" }));
        const source = page.getByText(/^flowchart LR/);
        await source.waitFor();
        if (!fixture.touch) await source.hover();
        const back = page.getByRole("button", { name: "다이어그램 보기" });
        await back.waitFor();
        // The source's own copy action is the one in the same corner, beside the way back.
        const backBox = await back.boundingBox();
        const copies = page.getByRole("button", { name: "코드 복사" });
        let copy = copies.first();
        for (const candidate of await copies.all()) {
          const candidateBox = await candidate.boundingBox();
          if (backBox && candidateBox && Math.abs(candidateBox.y - backBox.y) < 2) copy = candidate;
        }
        await eventually(async () => {
          expect(await fixture.hittable(back)).toBe(true);
          expect(await fixture.hittable(copy)).toBe(true);
        });
        const [a, b] = await Promise.all([back.boundingBox(), copy.boundingBox()]);
        if (!a || !b) throw new Error("A source action has no box");
        expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true);
        await fixture.press(copy);
        await eventually(async () =>
          expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
            /^flowchart LR/,
          ),
        );
        await fixture.press(back);
        await eventually(async () => expect(await diagram.isVisible()).toBe(true));
      }));

    test("selected answer text copies as its Markdown", () =>
      withFixture(profile, "markdown-elements", async (fixture) => {
        await fixture.page.getByRole("heading", { name: "알림 설계" }).waitFor();
        expect(await copyAnswer(fixture, "알림 설계", "12ms")).toBe(
          [
            "알림 설계\n=====",
            "### 전달 순서",
            "###### 참고 사항",
            "문단은 **굵게**, _기울임_, ~~두 물결 취소~~와 ~~한 물결 취소~~, `deliver()` 코드를 섞습니다. **설정(필수)**을 확인하세요.  \n월~금 오전 9~오후 6시에 100~200건을 처리합니다.",
            "3. 셋째 단계부터 시작합니다.\n4. 넷째 단계입니다.\n    - 넷째 단계의 하위 항목입니다.",
            "- [x] 끝난 작업\n- [ ] 남은 작업",
            "참고",
            "알림은 기기마다 한 번만 보냅니다.",
            "경고",
            "오래된 기기는 지웁니다.",
            "> 인용한 문장입니다.",
            "| 왼쪽 | 가운데 | 오른쪽 |\n| :-- | :-: | --: |\n| 접수 | 확인 | 12ms |",
          ].join("\n\n"),
        );
      }));

    test("a read shows its line numbers, and a line wider than the Pane scrolls inside its surface", () =>
      withFixture(profile, "code", async (fixture) => {
        const { page } = fixture;
        await openCodeTurn(fixture);
        await openCall(fixture, "Read src/routes.ts");
        for (const line of ["98", "99", "100"])
          await page.getByText(line, { exact: true }).first().waitFor();
        const wide = page.getByText(LONG_PATH, { exact: true }).first();
        await wide.waitFor();
        expect(await computed(wide, "font-family")).toContain("Sarasa Term K Nerd Font");
        expect(await scrollsInside(wide)).toBe(true);
        expect(await pageScrollsSideways(page)).toBe(false);
      }));

    test("an edit's diff marks removed lines red and added lines green, and scrolls inside", () =>
      withFixture(profile, "code", async (fixture) => {
        const { page } = fixture;
        await openCodeTurn(fixture);
        await openCall(fixture, "Edit src/routes.ts");
        await page.getByText("@@ -98,3 +98,3 @@", { exact: true }).waitFor();
        const removed = page.getByText(`-  notifications: ${LONG_PATH},`, { exact: true });
        const added = page.getByText('+  notifications: "/v1/notifications/deliver",', {
          exact: true,
        });
        await removed.waitFor();
        await added.waitFor();
        const red = await tint(removed);
        const green = await tint(added);
        expect(red && red.r > red.g).toBe(true);
        expect(green && green.g > green.r).toBe(true);
        expect(await scrollsInside(removed)).toBe(true);
        expect(await pageScrollsSideways(page)).toBe(false);
      }));

    test("a question's options show their previews in the code font", () =>
      withFixture(profile, "question-preview", async ({ page }) => {
        await page.getByText("어떤 배치로 할까요?").waitFor();
        await page.getByRole("radio", { name: "세로" }).waitFor();
        const preview = page.getByText("알림 | 기기 A | 기기 B", { exact: true });
        await preview.waitFor();
        expect(await computed(preview, "font-family")).toContain("Sarasa Term K Nerd Font");
        expect(await page.getByRole("radio", { name: "가로" }).innerText()).toContain(
          "알림 | 기기 A | 기기 B",
        );
      }));

    test("/ marks the characters a command matched", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await fixture.press(fixture.composer());
        await page.keyboard.type("/rev");
        const review = page.getByLabel(/^\/review/);
        await review.waitFor();
        const matched = review.getByText("rev", { exact: true });
        await matched.waitFor();
        expect(await review.innerText()).toContain("/review");
        expect(await background(matched)).not.toBeNull();
      }));
  });
