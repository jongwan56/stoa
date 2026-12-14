import { describe, expect, test } from "bun:test";
import type { Locator } from "playwright-core";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const clipboard = (fixture: Fixture) => fixture.page.evaluate(() => navigator.clipboard.readText());

type Box = { x: number; y: number; width: number; height: number };

async function expectClear(action: Locator, content: Box[], touch: boolean) {
  const box = await action.boundingBox();
  if (!box) throw new Error("The action has no box");
  expect(content.length).toBeGreaterThan(0);
  const intersects = (a: Box, b: Box) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  expect(content.some((rect) => intersects(box, rect))).toBe(false);
  if (touch) {
    const reach = await action.evaluate((element) => {
      const target = getComputedStyle(element, "::after");
      return {
        left: parseFloat(target.left),
        top: parseFloat(target.top),
        width: parseFloat(target.width),
        height: parseFloat(target.height),
        present: target.content !== "none",
      };
    });
    expect(reach.present).toBe(true);
    const hit = {
      x: box.x + reach.left,
      y: box.y + reach.top,
      width: reach.width,
      height: reach.height,
    };
    expect(hit.width).toBeGreaterThanOrEqual(44);
    expect(hit.height).toBeGreaterThanOrEqual(44);
    expect(content.some((rect) => intersects(hit, rect))).toBe(false);
  }
}

for (const profile of selectedProfiles())
  describe(`${profile.name} messages`, () => {
    test("an assistant answer renders its Markdown", () =>
      withFixture(profile, "markdown", async ({ page }) => {
        await page.getByRole("heading", { name: "동기화 점검 결과", level: 2 }).waitFor();
        await page.getByText("await queue.push(event);").waitFor();
        await page.getByRole("cell", { name: "48ms" }).waitFor();
        await page
          .getByRole("listitem")
          .filter({ hasText: /^실패하면 다시 시도합니다\.$/ })
          .waitFor();
        await page.getByText("오래된 기기는 90일 뒤 지웁니다.").waitFor();
        await page.getByRole("link", { name: "https://example.com/docs" }).waitFor();
        // Mermaid draws its diagram with its own controls.
        await page.getByRole("button", { name: "소스 보기" }).waitFor();
        for (const name of ["공백 파일", "인코딩 파일", "한글 파일", "일반 파일"])
          await page.getByRole("link", { name }).waitFor();
      }));

    test("reasoning stays folded until it is opened", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const reasoning = fixture.page.getByText("중복 제거 키가 turn마다 같은지 확인해야 한다");
        await fixture.page.getByText("중복 제거 키가 바뀌어 알림이 두 번 갑니다.").waitFor();
        expect(await reasoning.isVisible()).toBe(false);
        await fixture.press(fixture.page.getByRole("button", { name: "추론", exact: true }));
        await reasoning.waitFor();
      }));

    test("reasoning opens by itself once 추론 자동 펼치기 is on", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const always = fixture.page.getByRole("switch", { name: "추론 자동 펼치기" });
          await fixture.press(always);
          await eventually(async () => expect(await always.isChecked()).toBe(true));
          await fixture.goto("reasoning");
          await fixture.page.getByText("중복 제거 키가 turn마다 같은지 확인해야 한다").waitFor();
        },
        { ready: ({ page }) => page.getByRole("switch", { name: "추론 자동 펼치기" }) },
      ));

    test(
      profile.touch
        ? "a sent message's actions stay within reach without hover"
        : "a sent message's actions appear on hover",
      () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          const message = page.getByText("테스트를 돌리고 재시도 횟수를 5로 올려 주세요.");
          const copy = page.getByRole("button", { name: "메시지 복사" });
          const rewind = page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" });
          await message.waitFor();
          if (!fixture.touch) {
            expect(await fixture.hittable(copy)).toBe(false);
            await message.hover();
          }
          await eventually(async () => expect(await fixture.hittable(copy)).toBe(true));
          expect(await fixture.hittable(rewind)).toBe(true);
          await fixture.press(copy);
          await eventually(async () =>
            expect(await clipboard(fixture)).toBe("테스트를 돌리고 재시도 횟수를 5로 올려 주세요."),
          );
        }),
    );

    test("a code block copies its code", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const code = page.getByText("await queue.push(event);");
        const copy = page.getByRole("button", { name: "코드 복사" }).first();
        await code.waitFor();
        if (!fixture.touch) await code.hover();
        await eventually(async () => expect(await fixture.hittable(copy)).toBe(true));
        await fixture.press(copy);
        await eventually(async () =>
          expect(await clipboard(fixture)).toContain("await queue.push(event);"),
        );
      }));

    test("the copy action clears every fragment of the first code line", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const line = page.getByText("export async function deliver(event: Notification) {", {
          exact: true,
        });
        await line.scrollIntoViewIfNeeded();
        if (!fixture.touch) await line.hover();
        await page.evaluate(() => document.fonts.ready);
        // The first fence is the code sample. The Mermaid fence can also show as code while loading.
        const copy = page.getByRole("button", { name: "코드 복사" }).first();
        await eventually(async () => expect(await fixture.hittable(copy)).toBe(true));
        const geometry = await line.evaluate((node) => {
          const scroll = node.parentElement;
          const block = node.closest('[data-stoa-markdown-tag="pre"]');
          if (!scroll || !block) throw new Error("The first line has no code block");
          const clip = scroll.getBoundingClientRect();
          const blockRect = block.getBoundingClientRect();
          const style = getComputedStyle(block);
          const range = document.createRange();
          range.selectNodeContents(node);
          return {
            firstLineTop: node.getBoundingClientRect().top - blockRect.top,
            paddingTop: parseFloat(style.paddingTop),
            actionGutter: blockRect.right - clip.right - parseFloat(style.paddingLeft),
            fragments: Array.from(range.getClientRects(), (rect) => {
              const x = Math.max(rect.left, clip.left);
              return {
                x,
                y: rect.y,
                width: Math.min(rect.right, clip.right) - x,
                height: rect.height,
              };
            }).filter(({ width }) => width > 0),
          };
        });
        expect(geometry.paddingTop).toBe(12);
        expect(geometry.firstLineTop).toBeCloseTo(geometry.paddingTop, 1);
        expect(geometry.actionGutter).toBeCloseTo(32, 1);
        await expectClear(copy, geometry.fragments, fixture.touch);
      }));

    test("the inline diagram toolbar clears the nodes and connecting arrows", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        const diagram = page.getByRole("img", { name: "다이어그램", exact: true });
        await diagram.scrollIntoViewIfNeeded();
        const box = await diagram.boundingBox();
        if (!box) throw new Error("The diagram has no box");
        const corner = { position: { x: 8, y: box.height - 8 } };
        if (fixture.touch) await diagram.tap(corner);
        else await diagram.hover(corner);

        const frame = await page.getByTestId("mermaid-viewport").boundingBox();
        if (!frame) throw new Error("The diagram has no frame");
        expect(box.y - frame.y).toBeLessThanOrEqual(32);

        // Playwright gives iframe nodes and paths in the same page coordinates as the toolbar.
        const drawing = diagram.locator('iframe[title="다이어그램"]').contentFrame();
        const nodes = drawing.locator("svg .node");
        const edges = drawing.locator("svg .flowchart-link");
        expect(await nodes.count()).toBe(3);
        expect(await edges.count()).toBe(2);
        const shapes = await Promise.all(
          [...(await nodes.all()), ...(await edges.all())].map(async (shape) => {
            const rect = await shape.boundingBox();
            if (!rect) throw new Error("A diagram shape has no box");
            return rect;
          }),
        );
        const actions = ["확대", "축소", "보기 초기화", "소스 보기", "전체 화면"];
        const actionBoxes = [];
        for (const name of actions) {
          const action = page.getByRole("button", { name, exact: true });
          await expectClear(action, shapes, fixture.touch);
          const bounds = await action.boundingBox();
          if (!bounds) throw new Error("A diagram action has no box");
          expect(bounds.width).toBe(24);
          expect(bounds.height).toBe(24);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(box.y);
          actionBoxes.push(bounds);
        }
        expect(new Set(actionBoxes.map(({ y }) => y)).size).toBe(1);
      }));

    if (profile.name === "desktop") {
      test("Markdown diagrams follow the app palette across theme changes", async () => {
        for (const state of ["markdown", "file&file=preview%2Fdiagram.md"]) {
          await withFixture(
            profile,
            state,
            async ({ page }) => {
              const drawing = page.frameLocator('iframe[title="다이어그램"]');
              const svg = drawing.locator("svg");
              for (const scheme of ["light", "dark", "light"]) {
                const expected = await page.evaluate((scheme) => {
                  document.documentElement.classList.toggle("dark", scheme === "dark");
                  const role = (token: string) => {
                    const probe = document.createElement("span");
                    probe.style.color = `var(--${token})`;
                    document.body.append(probe);
                    const color = getComputedStyle(probe).color;
                    probe.remove();
                    return color;
                  };
                  return {
                    scheme,
                    fill: role("surface-muted"),
                    ink: role("foreground"),
                    line: role("muted-foreground"),
                  };
                }, scheme);
                await eventually(async () => {
                  const actual = await svg.evaluate((diagram) => {
                    const node = diagram.querySelector(".node rect");
                    const label = diagram.querySelector(".nodeLabel");
                    const line = diagram.querySelector(".flowchart-link");
                    if (!node || !label || !line) throw new Error("Incomplete flowchart");
                    return {
                      scheme: getComputedStyle(document.documentElement).colorScheme,
                      fill: getComputedStyle(node).fill,
                      ink: getComputedStyle(label).color,
                      line: getComputedStyle(line).stroke,
                    };
                  });
                  expect(actual).toEqual(expected);
                });
              }
            },
            { ready: ({ page }) => page.getByRole("img", { name: "다이어그램", exact: true }) },
          );
        }
      }, 35_000);
    }

    // Stoa: read from the agent's record; one it did not read shows apart (patch 0037).
    test("a sent image shows on its message and opens larger", () =>
      withFixture(profile, "image", async (fixture) => {
        const { page } = fixture;
        const thumbnail = page.getByRole("button", { name: "첨부한 이미지 보기" });
        await thumbnail.waitFor();
        await page.getByRole("img", { name: "에이전트가 읽지 못한 이미지" }).waitFor();
        await fixture.press(thumbnail);
        const viewer = page.getByRole("dialog");
        await viewer.waitFor();
        await page.keyboard.press("Escape");
        await viewer.waitFor({ state: "hidden" });
      }));

    test("a finished turn folds into its summary and opens again", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        const summary = page.getByRole("button", { name: /파일 \d+개 변경/ });
        const edit = page.getByRole("button", { name: "Edit src/config.ts" });
        await summary.waitFor();
        expect(await edit.count()).toBe(0);
        await fixture.press(summary);
        await edit.waitFor();
        await fixture.press(summary);
        await edit.waitFor({ state: "detached" });
      }));
  });
