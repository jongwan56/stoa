import { describe, expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import shellEn from "../../apps/web/src/i18n/resources/en/shell.json";
import shellKo from "../../apps/web/src/i18n/resources/ko/shell.json";
import {
  contextOptions,
  eventually,
  type Fixture,
  selectedProfiles,
  suiteBase,
  withFixture,
} from "./harness";

async function expectTreeActionsAligned(page: Page, scope: string) {
  const actions = await page
    .locator(scope)
    .first()
    .evaluate((tree) =>
      [".workspace-heading", ".tree-tab > .tree-item", ".tree-pane > .tree-item"].map((level) => {
        const button = tree.querySelector(`${level} .tree-actions > :last-child button`);
        if (!button) throw new Error(`Missing end action in ${level}`);
        const row = button.closest(".tree-item");
        const target = row?.querySelector(".tree-target");
        if (!row || !target) throw new Error(`Missing tree target in ${level}`);
        const box = button.getBoundingClientRect();
        return {
          center: box.x + box.width / 2,
          inset: row.getBoundingClientRect().right - target.getBoundingClientRect().right,
        };
      }),
    );
  expect(new Set(actions.map(({ center }) => center)).size).toBe(1);
  expect(actions.map(({ inset }) => inset)).toEqual([0, 0, 4]);
}

for (const profile of selectedProfiles().filter(({ touch }) => !touch)) {
  test("mouse navigation titles use the full content width at rest", async () => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext(contextOptions(profile));
      await context.addInitScript(() => localStorage.setItem("stoa.sidebar.width", "260"));
      const page = await context.newPage();
      const failures = [];
      for (const scenario of ["many", "default"]) {
        await page.goto(new URL(`/?navigationFixtures=${scenario}`, suiteBase()).href);
        await page.getByRole("tab").first().waitFor();
        await page.evaluate(() => document.fonts.ready);
        const rows = await page
          .locator('.workspace-list .tree-target, [role="tab"]')
          .evaluateAll((targets) =>
            targets.map((row) => {
              const title = row.querySelector("[data-identity-title]");
              const content = title?.parentElement?.parentElement?.parentElement;
              if (!title || !content) throw new Error("Missing navigation title");
              const state = row.querySelector(
                ".agent-runtime-status, .terminal-activity, .agent-status-cluster",
              );
              const titleEnd = title.getBoundingClientRect().right;
              const padding = Number.parseFloat(getComputedStyle(content).paddingInlineEnd);
              const paddedEnd = row.getBoundingClientRect().right - padding;
              const stateBox = state?.getBoundingClientRect();
              return {
                name: row.getAttribute("aria-label") ?? title.textContent,
                capsule: row.getAttribute("role") === "tab",
                titleGap: (stateBox?.left ?? paddedEnd) - titleEnd,
                trailingGap: paddedEnd - (stateBox?.right ?? titleEnd),
              };
            }),
          );
        for (const capsule of [false, true]) {
          const relevant = rows.filter((row) => row.capsule === capsule);
          expect(relevant.length).toBeGreaterThan(0);
          const gaps = relevant.filter(
            ({ titleGap, trailingGap }) => Math.abs(titleGap) > 0.5 || Math.abs(trailingGap) > 0.5,
          );
          if (gaps.length) failures.push({ scenario, capsule, examples: gaps.slice(0, 2) });
        }
        await expectTreeActionsAligned(page, ".workspace-list");
        const firstWorkspace = page.locator(".workspace-list .workspace-row").first();
        const workspaceRow = firstWorkspace.locator(".workspace-heading .tree-target");
        const tabRow = firstWorkspace.locator(".tree-tab > .tree-item .tree-target").first();
        const paneRow = firstWorkspace.locator(".tree-pane .tree-target").first();
        for (const [row, weight] of [
          [workspaceRow, "600"],
          [tabRow, "500"],
          [paneRow, "500"],
        ] as const) {
          expect(await row.evaluate((element) => getComputedStyle(element).fontWeight)).toBe(
            weight,
          );
        }
        const fills = await firstWorkspace.evaluate((workspace) =>
          [
            workspace,
            workspace.querySelector(".tree-tab"),
            workspace.querySelector(".tree-pane .tree-target"),
          ].map((element) => {
            if (!element) throw new Error("Missing navigation level");
            return getComputedStyle(element).backgroundColor;
          }),
        );
        expect(new Set(fills).size).toBe(3);
        expect(fills).not.toContain("rgba(0, 0, 0, 0)");
        if (scenario === "many") {
          const workspaceTitle = await workspaceRow.locator("[data-identity-title]").innerText();
          const tabTitle = tabRow.locator("[data-identity-title]");
          const paneTitle = paneRow.locator("[data-identity-title]");
          const fullTab = `${workspaceTitle}: 연결이 끊긴 뒤 작업 상태가 복구되는지 확인`;
          const fullPane = `${fullTab}: 키보드 포커스 순서 확인`;
          expect(await tabTitle.innerText()).toBe("연결이 끊긴 뒤 작업 상태가 복구되는지 확인");
          expect(await paneTitle.innerText()).toBe("키보드 포커스 순서 확인");
          for (const [row, title, fullTitle] of [
            [tabRow, tabTitle, fullTab],
            [paneRow, paneTitle, fullPane],
          ] as const) {
            expect(await row.getAttribute("aria-label")).toContain(fullTitle);
            await title.hover();
            await eventually(async () => {
              expect(await page.getByRole("tooltip").textContent()).toBe(fullTitle);
            });
          }
        }
      }
      expect(failures).toEqual([]);

      const inactive = page
        .getByRole("tab", { selected: false })
        .filter({ has: page.locator(".agent-status-cluster") })
        .first();
      const state = inactive.locator(".agent-status-cluster");
      const close = inactive.locator("..").getByRole("button");
      const title = inactive.locator("[data-identity-title]");
      const restingWidth = (await title.boundingBox())?.width;
      await inactive.hover();
      await eventually(async () => {
        expect(await state.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
        expect(await close.evaluate((element) => getComputedStyle(element).pointerEvents)).toBe(
          "auto",
        );
      });
      expect((await title.boundingBox())?.width).toBe(restingWidth);
      await page.mouse.move(0, 0);
      await page.keyboard.press("Tab");
      await inactive.focus();
      await eventually(async () => {
        expect(await state.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
        expect(await close.evaluate((element) => getComputedStyle(element).pointerEvents)).toBe(
          "auto",
        );
      });
    } finally {
      await browser.close();
    }
  });
}

for (const profile of selectedProfiles().filter(({ name }) => name === "tablet")) {
  test("narrower viewports use the compact shell while 1024px and up keep the quiet coarse-pointer desktop shell", async () => {
    const browser = await chromium.launch();
    try {
      // A foldable inner screen in landscape (1012×764, < 1024px) enters the compact shell.
      const compactContext = await browser.newContext(
        contextOptions({ ...profile, width: 1012, height: 764 }),
      );
      const compactPage = await compactContext.newPage();
      await compactPage.goto(new URL("/?navigationFixtures=muted", suiteBase()).href);
      await compactPage.getByRole("button", { name: "워크스페이스 전환" }).waitFor();
      expect(await compactPage.locator(".app-shell").getAttribute("data-compact")).toBe("true");
      expect(await compactPage.getByRole("tab").count()).toBe(0);
      await compactPage.getByRole("button", { name: "워크스페이스 전환" }).tap();
      await compactPage
        .locator('[data-slot="drawer-content"][data-side="left"] .terminal-activity')
        .first()
        .waitFor();
      await eventually(async () => {
        const drawerHit = await compactPage.evaluate(() => {
          const drawer = document.querySelector<HTMLElement>(
            '[data-slot="drawer-content"][data-side="left"]',
          );
          const term = drawer?.querySelector<HTMLElement>(".terminal-activity");
          const menu = term
            ?.closest<HTMLElement>(".tree-item")
            ?.querySelector<HTMLElement>(".tree-actions button");
          if (!drawer || !term || !menu) throw new Error("Missing drawer terminal row");
          const drawerBox = drawer.getBoundingClientRect();
          const termBox = term.getBoundingClientRect();
          const afterStyle = getComputedStyle(menu, "::after");
          const insideTerm = document.elementFromPoint(
            termBox.right - 2,
            termBox.top + termBox.height / 2,
          );
          const inRightGutter = document.elementFromPoint(
            drawerBox.right - 2,
            termBox.top + termBox.height / 2,
          );
          return {
            insideTermHitsMenu: Boolean(insideTerm?.closest(".tree-actions")),
            rightGutterHitsMenu: inRightGutter === menu,
            touchWidth: Math.round(Number.parseFloat(afterStyle.width)),
          };
        });
        expect(drawerHit).toEqual({
          insideTermHitsMenu: false,
          rightGutterHitsMenu: true,
          touchWidth: 44,
        });
      });
      await expectTreeActionsAligned(compactPage, '[data-slot="drawer-content"][data-side="left"]');
      await compactContext.close();

      // At 1024px and on tablets (1180×820), the desktop shell applies with quiet touch chrome.
      const context = await browser.newContext(contextOptions(profile));
      const page = await context.newPage();
      await page.goto(new URL("/?navigationFixtures=muted", suiteBase()).href);
      await page.getByRole("tab").first().waitFor();
      expect(await page.locator(".app-shell").getAttribute("data-compact")).toBe("false");
      await page.locator('[data-pane-id][data-pane-visible="true"]').first().waitFor();
      await page.evaluate(() => document.fonts.ready);

      // Rail rows match the 36px compact drawer rhythm with only the ⋮ menu visible.
      expect(await page.locator(".workspace-sidebar .tree-close").count()).toBe(0);
      expect(await page.locator(".workspace-sidebar .tree-handle").count()).toBe(0);
      const railRowHeight = await page
        .locator(".workspace-sidebar .tree-target")
        .first()
        .evaluate((el) => Math.round(el.getBoundingClientRect().height));
      expect(railRowHeight).toBe(36);
      await expectTreeActionsAligned(page, ".workspace-sidebar");

      // Only the active Tab reserves inline space for its close button; inactive Tabs stay clean.
      const tabCloseStates = await page.locator(".tab-item").evaluateAll((items) =>
        items.map((item) => {
          const close = item.querySelector<HTMLElement>(".tab-close-overlay");
          const slot = item.querySelector<HTMLElement>(".navigation-action-slot");
          const button = close?.querySelector<HTMLElement>("button");
          const content = item.querySelector<HTMLElement>(".navigation-content");
          const style = close ? getComputedStyle(close) : null;
          const slotBox = slot?.getBoundingClientRect();
          const buttonBox = button?.getBoundingClientRect();
          return {
            active: item.classList.contains("active"),
            opacity: style?.opacity,
            position: style?.position,
            slotWidth: slotBox ? Math.round(slotBox.width) : null,
            contentPr: content ? getComputedStyle(content).paddingInlineEnd : null,
            centered:
              slotBox && buttonBox
                ? Math.abs(buttonBox.left - slotBox.left - (slotBox.right - buttonBox.right)) <= 0.5
                : false,
          };
        }),
      );
      expect(tabCloseStates.filter((tab) => tab.active)).toEqual([
        {
          active: true,
          opacity: "1",
          position: "relative",
          slotWidth: 44,
          contentPr: "0px",
          centered: true,
        },
      ]);
      expect(tabCloseStates.filter((tab) => !tab.active).every((tab) => tab.opacity === "0")).toBe(
        true,
      );

      // Activating the last Tab must keep its close hit target clear of New Tab, and rail overflow
      // menus must keep their hit target clear of row content (e.g. a running Terminal command).
      await page.getByRole("tab").last().tap();
      const hitChecks = await page.evaluate(() => {
        const lastTab = [...document.querySelectorAll<HTMLElement>(".tab-item")].at(-1);
        const terminalActivity = document.querySelector<HTMLElement>(
          ".workspace-sidebar .terminal-activity",
        );
        if (!lastTab || !terminalActivity) throw new Error("Missing Tab or rail Terminal row");
        const tabBox = lastTab.getBoundingClientRect();
        const pastTabRight = document.elementFromPoint(
          tabBox.right + 2,
          tabBox.top + tabBox.height / 2,
        );
        const termBox = terminalActivity.getBoundingClientRect();
        const insideTerminal = document.elementFromPoint(
          termBox.right - 2,
          termBox.top + termBox.height / 2,
        );
        return {
          pastTabHitsClose: Boolean(pastTabRight?.closest(".tab-close-overlay")),
          insideTerminalHitsMenu: Boolean(insideTerminal?.closest(".tree-actions")),
        };
      });
      expect(hitChecks).toEqual({
        pastTabHitsClose: false,
        insideTerminalHitsMenu: false,
      });
      await page.getByRole("tab").first().tap();
      await page.locator('[data-pane-id][data-pane-visible="true"]').nth(1).waitFor();

      // Split Panes align at 44px headers; unfocused Panes hide actions out of layout until tapped.
      const readPanes = () =>
        page.locator('[data-pane-id][data-pane-visible="true"]').evaluateAll((panes) =>
          panes.map((pane) => {
            const muted = pane.querySelector(".pane-muted-title-indicator");
            return {
              focused: pane.classList.contains("focused"),
              headerHeight: Math.round(
                pane.querySelector("header")?.getBoundingClientRect().height ?? 0,
              ),
              visibleActions: [...pane.querySelectorAll<HTMLElement>(".pane-header-actions > *")]
                .filter((el) => getComputedStyle(el).display !== "none")
                .map((el) => el.getAttribute("aria-label")),
              mutedIndicator: muted ? getComputedStyle(muted).display : null,
            };
          }),
        );
      const before = await readPanes();
      expect(before.every((pane) => pane.headerHeight === 44)).toBe(true);
      expect(
        before.filter((pane) => !pane.focused).every((pane) => pane.visibleActions.length === 0),
      ).toBe(true);
      expect(before.find((pane) => pane.focused)?.visibleActions).toEqual([
        "완료 알림 켜기",
        "Codex 패널 1 메뉴",
      ]);

      await page
        .locator('[data-pane-id][data-pane-visible="true"].pane-unfocused .pane-drag-handle')
        .first()
        .tap();
      await eventually(async () => {
        const after = await readPanes();
        expect(after.every((pane) => pane.headerHeight === 44)).toBe(true);
        expect(after[0]?.focused).toBe(false);
        expect(after[0]?.visibleActions).toEqual([]);
        expect(after[0]?.mutedIndicator).toBe("flex");
        expect(after[1]?.focused).toBe(true);
        expect(after[1]?.visibleActions).toEqual(["터미널 패널 2 메뉴"]);
      });

      await page.getByRole("button", { name: "터미널 패널 2 메뉴" }).tap();
      await page.getByRole("menuitem", { name: "좌우 분할" }).waitFor();
      await page.getByRole("menuitem", { name: "패널 닫기" }).waitFor();
    } finally {
      await browser.close();
    }
  });
}

/** The Pane targets the Agent Pane asked Stoa to open, in order. */
/** Where the Workspace heading drew its label: whole on the heading's row beside the controls,
 * or out of sight below it, and whether the label's text fits beside the controls. */
async function workspaceHeading(page: Page, scope: string) {
  await page.evaluate(() => document.fonts.ready);
  return page
    .locator(`${scope} .sidebar-attention-filter`)
    .first()
    .evaluate((heading) => {
      const row = heading.firstElementChild as HTMLElement;
      const label = heading.querySelector<HTMLElement>('[data-slot="attention-heading-label"]');
      const controls = heading.querySelector<HTMLElement>('[data-slot="attention-controls"]');
      if (!label || !controls) throw new Error("The Workspace heading lost its label or controls");
      const rowBox = row.getBoundingClientRect();
      const labelBox = label.getBoundingClientRect();
      const style = (element: Element) => getComputedStyle(element);
      const px = (value: string) => Number.parseFloat(value) || 0;
      const text = document.createRange();
      text.selectNodeContents(label);
      const gap = px(style(row).columnGap);
      const needed =
        px(style(label).paddingLeft) +
        text.getBoundingClientRect().width +
        gap +
        [...controls.children].reduce(
          (width, child) =>
            width +
            child.getBoundingClientRect().width +
            px(style(child).marginLeft === "auto" ? "0" : style(child).marginLeft) +
            px(style(child).marginRight),
          px(style(controls).columnGap) * (controls.children.length - 1),
        );
      const room = rowBox.width - px(style(row).paddingLeft) - px(style(row).paddingRight);
      const shown = labelBox.top >= rowBox.top && labelBox.bottom <= rowBox.bottom;
      return {
        fits: needed <= room + 0.5,
        shown,
        hidden: labelBox.top >= rowBox.bottom,
        // A shown label ends before the controls begin.
        clear: !shown || labelBox.right <= controls.getBoundingClientRect().left + 0.5,
      };
    });
}

// The heading's label gives way to its controls by whether its words fit, in either language,
// in the rail at any width and in the compact drawer.
for (const profile of selectedProfiles().filter(({ name }) => name !== "tablet")) {
  test("the Workspace heading shows its label exactly where it fits beside the controls", async () => {
    const browser = await chromium.launch();
    try {
      const cases: {
        at: string;
        locale: string;
        heading: Awaited<ReturnType<typeof workspaceHeading>>;
      }[] = [];
      for (const [locale, shell] of [
        ["ko-KR", shellKo],
        ["en-US", shellEn],
      ] as const) {
        for (const width of profile.touch ? [0] : [240, 300, 420]) {
          const context = await browser.newContext({ ...contextOptions(profile), locale });
          if (width)
            await context.addInitScript(
              (value) => localStorage.setItem("stoa.sidebar.width", value),
              String(width),
            );
          const page = await context.newPage();
          await page.goto(new URL("/?navigationFixtures", suiteBase()).href);
          const scope = profile.touch ? '[data-slot="drawer-content"]' : ".workspace-sidebar";
          if (profile.touch)
            await page.getByRole("button", { name: shell.mobile.switchWorkspace }).tap();
          await page.locator(`${scope} .sidebar-attention-filter`).first().waitFor();
          cases.push({
            at: `${locale} ${width || "drawer"}`,
            locale,
            heading: await workspaceHeading(page, scope),
          });
          await context.close();
        }
      }
      for (const { at, heading } of cases) {
        expect({ at, drawn: heading.shown !== heading.hidden, clear: heading.clear }).toEqual({
          at,
          drawn: true,
          clear: true,
        });
        expect({ at, shown: heading.shown }).toEqual({ at, shown: heading.fits });
      }
      // Both outcomes occur: a wide rail names the list, and English gives way in the drawer.
      if (profile.touch)
        expect(cases.find(({ locale }) => locale === "en-US")?.heading.shown).toBe(false);
      else
        expect(
          cases.filter(({ at }) => at.endsWith(" 420")).every(({ heading }) => heading.shown),
        ).toBe(true);
    } finally {
      await browser.close();
    }
  });
}

const targets = async (fixture: Fixture) =>
  (await fixture.navigations()).map((navigation) => navigation.target);

/** Shows a sent message's or answer's actions as their user reaches them. */
async function reach(fixture: Fixture, text: string) {
  const line = fixture.page.getByText(text);
  await line.waitFor();
  if (!fixture.touch) await line.hover();
}

for (const profile of selectedProfiles())
  describe(`${profile.name} subagents, files and history`, () => {
    test("a subagent track row opens that subagent's conversation as a Stoa Pane", () =>
      withFixture(profile, "tracks", async (fixture) => {
        const { page } = fixture;
        await page.getByRole("button", { name: "작업 3개 중 1개 완료" }).waitFor();
        await fixture.press(page.getByRole("button", { name: "1개 실행 중" }));
        await fixture.pressSettled(page.getByRole("menuitem", { name: /^키보드 레이아웃 분석/ }));
        const open = await fixture.request((request) => request.type === "openSubagent");
        expect(open.subagentId).toBe("fixture-subagent");
        // The fixture opens the projection Pane the Host answers with.
        await page
          .getByText("키보드 레이아웃을 바꾸는 코드를 찾아 원인을 정리해 주세요.")
          .waitFor();
      }));

    test("a subagent's Pane reads its conversation without a composer", () =>
      withFixture(
        profile,
        "subagent",
        async (fixture) => {
          const { page } = fixture;
          await page.getByRole("button", { name: "상위 에이전트 열기" }).waitFor();
          expect(await fixture.composer().count()).toBe(0);
          const timeline = await fixture.request(
            (request) => request.type === "agent.provider_subagents.timeline.get.request",
          );
          expect(timeline.subagentId).toBe("fixture-subagent");
        },
        { ready: ({ page }) => page.getByText("가 높이 500px 미만에서 Composer를 접습니다.") },
      ));

    test("a file link in an answer, with a space in its path, opens a file Pane", () =>
      withFixture(profile, "markdown", async (fixture) => {
        await fixture.press(fixture.page.getByRole("link", { name: "공백 파일" }));
        await eventually(async () =>
          expect(await targets(fixture)).toEqual([{ kind: "file", path: "My Report.md" }]),
        );
        await fixture.page.getByText("공백이 있는 파일 이름입니다.").waitFor();
      }));

    test("a folder link in an answer opens the explorer at that folder, expanded", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("link", { name: "문서 폴더" }));
        await eventually(async () =>
          expect(await targets(fixture)).toEqual([{ kind: "files", path: "docs" }]),
        );
        await page.getByText("retries.md", { exact: true }).waitFor();
      }));

    test("a folder link outside the workspace opens an explorer rooted at that folder", () =>
      withFixture(profile, "markdown", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("link", { name: "~/projects/handoff/" }));
        await eventually(async () =>
          expect(await fixture.navigations()).toEqual([
            { target: { kind: "files" }, cwd: "~/projects/handoff" },
          ]),
        );
        const file = page.getByText("1-plan.md", { exact: true });
        await file.waitFor();
        await fixture.press(file);
        await eventually(async () =>
          expect(await fixture.navigations()).toEqual([
            { target: { kind: "files" }, cwd: "~/projects/handoff" },
            { target: { kind: "file", path: "1-plan.md" }, cwd: "~/projects/handoff" },
          ]),
        );
        await page.getByRole("heading", { name: "핸드오프 계획" }).waitFor();
      }));

    test("the explorer expands a folder and opens a file from it", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByText("docs", { exact: true }));
          const file = page.getByText("retries.md", { exact: true });
          await file.waitFor();
          await page.getByText("한글 보고서.md", { exact: true }).waitFor();
          await fixture.press(file);
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "docs/retries.md" }]),
          );
          await page.getByRole("heading", { name: "재시도" }).waitFor();
        },
        { ready: ({ page }) => page.getByText("sample.md", { exact: true }) },
      ));

    test("a file Pane shows the file's source", () =>
      withFixture(
        profile,
        "file",
        async ({ page }) => {
          await page.getByText("export const timeoutMs = 10_000;").waitFor();
          await page.getByText("3 라인").waitFor();
        },
        { ready: ({ page }) => page.getByText("export const retries = 3;") },
      ));

    test("rewinding to a sent message rewinds the conversation and restores its words", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "테스트를 돌리고 재시도 횟수를 5로 올려 주세요.");
        await fixture.press(page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }));
        await fixture.pressSettled(page.getByRole("menuitem", { name: "대화 되감기" }));
        const rewind = await fixture.request((request) => request.type === "agent.rewind.request");
        expect(rewind).toMatchObject({ messageId: "tools-1", mode: "conversation" });
        await eventually(async () =>
          expect(await fixture.composer().inputValue()).toBe(
            "테스트를 돌리고 재시도 횟수를 5로 올려 주세요.",
          ),
        );
      }));

    test("forking from an answer asks the Host to fork the agent's own session there", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "의 재시도 횟수를 5로 올렸습니다.");
        await fixture.press(page.getByRole("button", { name: "이 대화에서 분기" }));
        await fixture.pressSettled(
          page.getByRole("menuitem", { name: "이 지점에서 새 패널로 분기" }),
        );
        const fork = await fixture.request((request) => request.type === "forkAgent");
        expect(fork.boundary).toEqual(expect.objectContaining({ boundaryMessageId: "tools-5" }));
        expect(fork.placement).toBe("beside");
        // No draft opens in its place: the copy is the agent's, not a new chat with the old one
        // attached.
        expect(await targets(fixture)).toEqual([]);
      }));

    test("an agent whose Host cannot fork its session offers no fork", () =>
      withFixture(profile, "tools&fork=none", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "의 재시도 횟수를 5로 올렸습니다.");
        expect(await page.getByRole("button", { name: "이 대화에서 분기" }).count()).toBe(0);
      }));

    test("a tail-only Fork Host forks from the end without a boundary", () =>
      withFixture(profile, "tools&fork=tail", async (fixture) => {
        const { page } = fixture;
        await reach(fixture, "의 재시도 횟수를 5로 올렸습니다.");
        const buttons = page.getByRole("button", { name: "이 대화에서 분기" });
        expect(await buttons.count()).toBe(1);
        await fixture.press(buttons);
        await fixture.pressSettled(
          page.getByRole("menuitem", { name: "이 지점에서 새 패널로 분기" }),
        );
        const fork = await fixture.request((request) => request.type === "forkAgent");
        expect(fork.boundary).toEqual({});
        expect(fork.placement).toBe("beside");
      }));

    test("a read-only shared conversation hides its composer, prompts and fork", () =>
      withFixture(
        profile,
        "readonly",
        async (fixture) => {
          const { page } = fixture;
          expect(await fixture.composer().count()).toBe(0);
          expect(await page.getByText("어떤 색상을 사용할까요?").count()).toBe(0);
          expect(await page.getByRole("button", { name: "이 대화에서 분기" }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByText("화면 색과 크기를 정해 주세요.") },
      ));

    test("a read-only shared conversation offers no rewind", () =>
      withFixture(
        profile,
        "readonly",
        async (fixture) => {
          const { page } = fixture;
          await reach(fixture, "화면 색과 크기를 정해 주세요.");
          expect(
            await page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }).count(),
          ).toBe(0);
          // The sent message keeps its other actions.
          expect(await page.getByRole("button", { name: "메시지 복사" }).count()).toBeGreaterThan(
            0,
          );
        },
        { ready: ({ page }) => page.getByText("화면 색과 크기를 정해 주세요.") },
      ));

    test("a Pane that fails to draw offers a retry", () =>
      withFixture(
        profile,
        "pane-error",
        async (fixture) => {
          const { page } = fixture;
          await page.getByText("Invariant failed: SheetPaneHostProvider is required").waitFor();
          await fixture.press(page.getByRole("button", { name: "다시 시도" }));
          await fixture.composer().waitFor();
        },
        {
          ready: ({ page }) => page.getByRole("heading", { name: "이 패널을 표시하지 못했습니다" }),
        },
      ));

    test("a new agent's draft Pane starts with its provider's composer", () =>
      withFixture(profile, "draft", async (fixture) => {
        const { page } = fixture;
        await page.getByRole("button", { name: /^모델 선택 · 기본값 · GPT-5\.4$/ }).waitFor();
        await fixture.press(fixture.composer());
        await page.keyboard.type("새 에이전트");
        expect(await fixture.composer().inputValue()).toBe("새 에이전트");
      }));
  });

for (const profile of selectedProfiles()) {
  test(`${profile.name} late key storage writes cannot undo a new Host pin`, () =>
    withFixture(profile, "markdown", async ({ page }) => {
      const modulePath = "/src/e2e/key-store.ts";
      const stale = await page.evaluate(async (path) => {
        const { keyStore } = (await import(
          path
        )) as typeof import("../../apps/web/src/e2e/key-store");
        const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
          "deriveBits",
        ]);
        const token = await keyStore.putDevice(await keyStore.checkpoint(), {
          deviceId: "same-device",
          pair,
        });
        return keyStore.putHost(token, "same-device", "host", {
          identityKey: "before-reset",
          keys: {},
        });
      }, modulePath);
      const competing = await page.context().newPage();
      try {
        await competing.goto(page.url());
        await competing.evaluate(async (path) => {
          const { keyStore } = (await import(
            path
          )) as typeof import("../../apps/web/src/e2e/key-store");
          await keyStore.putHost(await keyStore.checkpoint(), "same-device", "host", {
            identityKey: "after-reset",
            keys: {},
          });
        }, modulePath);
        const result = await page.evaluate(
          async ({ path, stale }) => {
            const { keyStore, DeviceStorageChanged } = (await import(
              path
            )) as typeof import("../../apps/web/src/e2e/key-store");
            const results = await Promise.allSettled([
              keyStore.putHost(stale, "same-device", "host", {
                identityKey: "before-reset",
                keys: {},
              }),
              keyStore.clear(stale, "same-device"),
              keyStore.putNotificationInstallation(stale, "same-device", {
                installationId: "old",
                notificationKey: "old",
                language: "en",
                completed: [],
              }),
            ]);
            return {
              blocked: results.every(
                (result) =>
                  result.status === "rejected" && result.reason instanceof DeviceStorageChanged,
              ),
              pin: (await keyStore.host("same-device", "host"))?.identityKey,
            };
          },
          { path: modulePath, stale },
        );
        expect(result).toEqual({ blocked: true, pin: "after-reset" });
      } finally {
        await competing.close();
      }
    }));
}

for (const profile of selectedProfiles()) {
  test(`${profile.name} logout retries key deletion on startup for the Server-removed device`, () =>
    withFixture(profile, "markdown", async ({ page }) => {
      const deviceId = "signed-out-device";
      await page.route("**/api/auth/status", (route) =>
        route.fulfill({ json: { authenticated: true, device: { id: deviceId } } }),
      );
      const concurrentTab = await page.context().newPage();
      await concurrentTab.goto(page.url());
      await page.route("**/api/auth/logout", async (route) => {
        await concurrentTab.evaluate(async (deviceId) => {
          const storePath = "/src/e2e/key-store.ts";
          const { keyStore } = (await import(
            storePath
          )) as typeof import("../../apps/web/src/e2e/key-store");
          await keyStore.putHost(await keyStore.checkpoint(), deviceId, "updated-host", {
            identityKey: "new-pin",
            keys: {},
          });
        }, deviceId);
        await route.fulfill({ json: { authenticated: false } });
      });
      const result = await page.evaluate(async (deviceId) => {
        const storePath = "/src/e2e/key-store.ts";
        const enrollmentPath = "/src/e2e/enrollment.ts";
        const { keyStore, LOGOUT_KEY_CLEANUP } = (await import(
          storePath
        )) as typeof import("../../apps/web/src/e2e/key-store");
        const { signOutDevice, resumeKeyInvitation } = (await import(enrollmentPath)) as {
          signOutDevice: (
            id: string,
            beforeLogout: () => Promise<void>,
            signedOut: () => void,
          ) => Promise<boolean>;
          resumeKeyInvitation: () => Promise<void>;
        };
        const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
          "deriveBits",
        ]);
        const enrolled = await keyStore.putDevice(await keyStore.checkpoint(), { deviceId, pair });
        await keyStore.putHost(enrolled, deviceId, "host", { identityKey: "host-pin", keys: {} });

        const transaction = IDBDatabase.prototype.transaction;
        let failedOnce = false;
        IDBDatabase.prototype.transaction = function (stores, mode, options) {
          if (!failedOnce && this.name === "stoa.e2e" && mode === "readwrite") {
            failedOnce = true;
            throw new Error("temporary IndexedDB write failure");
          }
          return transaction.call(this, stores, mode, options);
        };
        let signedOut: boolean;
        try {
          signedOut = await signOutDevice(
            deviceId,
            async () => {},
            () => {},
          );
        } finally {
          IDBDatabase.prototype.transaction = transaction;
        }
        const queued = JSON.parse(localStorage.getItem(LOGOUT_KEY_CLEANUP) ?? "[]");
        const stillPinned = !!(await keyStore.host(deviceId, "host"));
        await resumeKeyInvitation();
        return {
          signedOut,
          queued,
          stillPinned,
          cleaned:
            !(await keyStore.device(deviceId)) &&
            !(await keyStore.host(deviceId, "host")) &&
            !(await keyStore.host(deviceId, "updated-host")),
          currentDevice: (await keyStore.currentDeviceId()) ?? null,
          journalCleared: localStorage.getItem(LOGOUT_KEY_CLEANUP) === null,
        };
      }, deviceId);
      await concurrentTab.close();
      expect(result).toEqual({
        signedOut: true,
        queued: [deviceId],
        stillPinned: true,
        cleaned: true,
        currentDevice: null,
        journalCleared: true,
      });
    }));
}
