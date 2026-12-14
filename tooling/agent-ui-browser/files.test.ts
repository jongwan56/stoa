import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The `file` state opening `path`, optionally at `line`. */
const fileState = (path: string, line?: number) =>
  `file&file=${encodeURIComponent(path)}${line ? `&line=${line}` : ""}`;

const sourceReady = { ready: ({ page }: Fixture) => page.getByText("export const retries = 3;") };

/** The file text the editor shows, line by line. */
function editorText({ page }: Fixture) {
  return page.getByRole("textbox").first().innerText();
}

/** The contents the fixture Host received for writes of `path`. */
async function writes(fixture: Fixture, path = "src/config.ts") {
  return (await fixture.protocol("fs.file.write.request"))
    .filter((request) => request.path === path)
    .map((request) => String(request.content));
}

/** Puts the cursor at the end of the editor's first line, as a click or tap there does. */
async function editFirstLine(fixture: Fixture) {
  await fixture.press(fixture.page.getByText("export const retries = 3;"));
  await fixture.page.keyboard.press("End");
}

/** The Pane's find shortcut on the browser's platform, as the Host reads it. */
async function findShortcut({ page }: Fixture) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  return mac ? "Meta+f" : "Control+f";
}

/** The Pane's save shortcut on the browser's platform. */
async function saveShortcut({ page }: Fixture) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
  return mac ? "Meta+s" : "Control+s";
}

for (const profile of selectedProfiles())
  describe(`${profile.name} file Pane`, () => {
    test("the toolbar shows the file's size, lines and cursor, which follows the caret", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await page.getByText("59 B", { exact: true }).waitFor();
          await page.getByText("3 라인", { exact: true }).waitFor();
          await page.getByText("줄 1, 열 1", { exact: true }).waitFor();
          await fixture.press(page.getByText("export const timeoutMs = 10_000;"));
          await page.getByText(/^줄 2, 열 \d+$/).waitFor();
          await page.getByRole("group", { name: "src/config.ts 소스 편집기" }).waitFor();
          // A file without a preview offers no Preview|Source choice.
          expect(await page.getByRole("button", { name: "미리보기", exact: true }).count()).toBe(0);
        },
        sourceReady,
      ));

    test("typing edits the file, marks it unsaved, and saves only when saved explicitly", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          const save = page.getByRole("button", { name: "저장", exact: true });
          expect(await save.isDisabled()).toBe(true);
          await editFirstLine(fixture);
          await page.keyboard.type(" // 메모");
          await page.getByText("export const retries = 3; // 메모").waitFor();
          await page.getByLabel("저장되지 않은 변경사항").waitFor();
          expect(await save.isEnabled()).toBe(true);
          expect(await writes(fixture)).toEqual([]);
          await fixture.press(save);
          await eventually(async () =>
            expect(await writes(fixture)).toContain(
              "export const retries = 3; // 메모\nexport const timeoutMs = 10_000;\n",
            ),
          );
          await page.getByLabel("파일 편집기 · clean").waitFor();
          expect(await page.getByLabel("저장되지 않은 변경사항").count()).toBe(0);
          expect(await save.isDisabled()).toBe(true);
        },
        sourceReady,
      ));

    test("Korean typed through an IME lands in the file once on Mod+S", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page, cdp } = fixture;
          await editFirstLine(fixture);
          await cdp.send("Input.imeSetComposition", {
            text: "한",
            selectionStart: 1,
            selectionEnd: 1,
          });
          await cdp.send("Input.imeSetComposition", {
            text: "한글",
            selectionStart: 2,
            selectionEnd: 2,
          });
          await cdp.send("Input.insertText", { text: "한글" });
          await page.getByText("export const retries = 3;한글").waitFor();
          await page.keyboard.press(await saveShortcut(fixture));
          await eventually(async () =>
            expect((await writes(fixture)).at(-1)).toBe(
              "export const retries = 3;한글\nexport const timeoutMs = 10_000;\n",
            ),
          );
        },
        sourceReady,
      ));

    test("a change on disk to an unedited file shows the new text", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "디스크에서 바꾸기" }));
          await page.getByText("export const changedOnDisk = true;").waitFor();
          expect(await page.getByRole("alert").count()).toBe(0);
          await page.getByText("4 라인", { exact: true }).waitFor();
        },
        sourceReady,
      ));

    test("a save the Host refuses says so, and a change on disk then offers overwrite and reload", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "쓰기 막기" }));
          await editFirstLine(fixture);
          await page.keyboard.type(" // 내 편집");
          await fixture.press(page.getByRole("button", { name: "저장", exact: true }));
          await page.getByText("저장 실패", { exact: true }).waitFor();
          await fixture.press(page.getByRole("button", { name: "디스크에서 바꾸기" }));
          const alert = page.getByRole("alert").filter({ hasText: "디스크에서 변경됨" });
          await alert.waitFor();
          await alert
            .getByText("편집한 내용이 열려 있습니다. 유지할 버전을 선택하세요.", { exact: true })
            .waitFor();
          // The edit stays in the editor until the user picks a version.
          await page.getByText("export const retries = 3; // 내 편집").waitFor();
          await fixture.press(page.getByRole("button", { name: "쓰기 막기" }));
          await fixture.press(alert.getByRole("button", { name: "덮어쓰기" }));
          await eventually(async () =>
            expect((await writes(fixture)).at(-1)).toBe(
              "export const retries = 3; // 내 편집\nexport const timeoutMs = 10_000;\n",
            ),
          );
          await alert.waitFor({ state: "detached" });
        },
        sourceReady,
      ));

    test("reloading over an edit asks first, then shows the disk's text", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "쓰기 막기" }));
          await editFirstLine(fixture);
          await page.keyboard.type(" // 버릴 편집");
          await fixture.press(page.getByRole("button", { name: "저장", exact: true }));
          await page.getByText("저장 실패", { exact: true }).waitFor();
          await fixture.press(page.getByRole("button", { name: "디스크에서 바꾸기" }));
          const alert = page.getByRole("alert").filter({ hasText: "디스크에서 변경됨" });
          await fixture.press(alert.getByRole("button", { name: "새로고침" }));
          const dialog = page.getByRole("alertdialog", {
            name: "디스크에서 다시 로드하시겠습니까?",
          });
          await dialog.getByText("다시 불러오면 저장하지 않은 편집 내용이 사라집니다.").waitFor();
          await fixture.pressSettled(dialog.getByRole("button", { name: "새로고침" }));
          await page.getByText("export const changedOnDisk = true;").waitFor();
          await eventually(async () =>
            expect(await editorText(fixture)).not.toContain("버릴 편집"),
          );
          await alert.waitFor({ state: "detached" });
        },
        sourceReady,
      ));

    test("a file deleted on disk while open says so and keeps the open copy", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "디스크에서 지우기" }));
          const alert = page
            .getByRole("alert")
            .filter({ hasText: "디스크에서 파일이 삭제되었습니다" });
          await alert
            .getByText("이 탭에 열려 있던 내용은 남아 있습니다.", { exact: true })
            .waitFor();
          expect(await alert.getByRole("button").count()).toBe(0);
          await page.getByText("export const retries = 3;").waitFor();
        },
        sourceReady,
      ));

    test("a line target opens a Markdown file on its source at that line", () =>
      withFixture(
        profile,
        fileState("docs/retries.md", 3),
        async ({ page }) => {
          await page.getByText(/^줄 3, 열 1$/).waitFor();
          expect(
            await page
              .getByRole("button", { name: "소스", exact: true })
              .getAttribute("aria-pressed"),
          ).toBe("true");
        },
        { ready: ({ page }) => page.getByText("요청은 최대 5번 다시 시도합니다.") },
      ));

    test("a Markdown file previews its front matter as a table and its body as a document", () =>
      withFixture(
        profile,
        fileState("preview/links.md"),
        async ({ page }) => {
          for (const cell of ["title", "링크 모음", "owner", "stoa"])
            await page.getByText(cell, { exact: true }).waitFor();
          await page.getByRole("link", { name: "설정 파일" }).waitFor();
          expect(
            await page
              .getByRole("button", { name: "미리보기", exact: true })
              .getAttribute("aria-pressed"),
          ).toBe("true");
        },
        { ready: ({ page }) => page.getByRole("heading", { name: "링크 문서" }) },
      ));

    test("a Markdown preview's link to a workspace file opens that file", () =>
      withFixture(
        profile,
        fileState("preview/links.md"),
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("link", { name: "설정 파일" }));
          await eventually(async () =>
            expect(await fixture.navigations()).toEqual([
              { target: { kind: "file", path: "src/config.ts" }, cwd: "/fixture" },
            ]),
          );
          await page.getByText("export const retries = 3;").waitFor();
        },
        { ready: ({ page }) => page.getByRole("heading", { name: "링크 문서" }) },
      ));

    test("the browser resumes the Host's saved address and records the next navigation", () =>
      withFixture(
        profile,
        fileState("preview/plan.html"),
        async (fixture) => {
          const { page } = fixture;
          let saved = "/fixture/preview/second.html";
          let failRestore = false;
          await page.route("**/__stoa_fixture__/preview-address/*", async (route) => {
            if (route.request().method() === "PUT") {
              saved = route.request().postDataJSON().address;
              await route.fulfill({ status: 204 });
            } else if (failRestore) {
              await route.fulfill({ status: 503 });
            } else {
              await route.fulfill({ json: { supported: true, address: saved } });
            }
          });
          const url = new URL(page.url());
          url.searchParams.set("previewResume", "1");
          await page.goto(url.href);
          const address = page.getByRole("textbox", { name: "웹 미리보기 주소" });
          const document = page
            .frameLocator('iframe[title="HTML 미리보기"]')
            .frameLocator('iframe[title="HTML"]');
          await document.getByRole("heading", { name: "두 번째 HTML 문서" }).waitFor();
          expect(await address.inputValue()).toBe(saved);
          await address.fill("/fixture/preview/plan.html");
          await address.press("Enter");
          await eventually(async () => expect(saved).toBe("/fixture/preview/plan.html"));
          await page.reload();
          await document.getByRole("heading", { name: "계획 페이지" }).waitFor();
          failRestore = true;
          await page.reload();
          await page.getByText("Host에서 마지막 미리보기 주소를 가져오지 못했습니다.").waitFor();
          failRestore = false;
          await address.fill("/fixture/preview/second.html");
          await address.press("Enter");
          await eventually(async () => expect(saved).toBe("/fixture/preview/second.html"));
        },
        { ready: ({ page }) => page.getByRole("textbox", { name: "웹 미리보기 주소" }) },
      ));

    test("the native browser uses one surface for HTML, public websites and Host previews", () =>
      withFixture(
        profile,
        fileState("preview/plan.html"),
        async (fixture) => {
          const { page } = fixture;
          await page.addInitScript(() => {
            let url: string | undefined;
            const commands: Record<string, unknown>[] = [];
            const shell = {
              isTauri: true,
              nativeBrowserCommands: commands,
              __TAURI_INTERNALS__: {
                metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
                async invoke(command: string, args: { action: { type: string; url?: string } }) {
                  if (command === "native_environment")
                    return {
                      protocolMajor: 2,
                      protocolMinor: 14,
                      shellVersion: "0.2.71",
                      platform: "macos",
                      appOrigin: location.origin,
                      capabilities: ["browserPaneV1"],
                    };
                  if (command === "browser_pane") {
                    const action = args.action;
                    commands.push(action);
                    if (action.type === "navigate") {
                      if (action.url === "https://unsupported.example.test/")
                        throw new Error("주소를 열 수 없습니다.");
                      url =
                        action.url === "https://account.example.test/reading"
                          ? "https://account.example.test/login"
                          : action.url;
                    }
                    if (action.type === "html") url = undefined;
                    return { url, loading: false };
                  }
                  return null;
                },
                transformCallback: () => 1,
              },
            };
            Object.assign(window, shell);
          });
          let saved: string | null = null;
          let failWrite = false;
          await page.route("**/__stoa_fixture__/preview-address/*", (route) => {
            if (route.request().method() === "PUT") {
              if (failWrite) return route.fulfill({ status: 503 });
              saved = route.request().postDataJSON().address;
              return route.fulfill({ status: 204 });
            }
            return route.fulfill({ json: { supported: true, address: saved } });
          });
          const requests: unknown[] = [];
          const grant = "https://b-fixture.preview.example.test/_stoa/open#grant";
          await page.route("**/__stoa_fixture__/preview-session", (route) => {
            requests.push(route.request().postDataJSON());
            return route.fulfill({
              json: {
                id: "fixture",
                url: grant,
                origin: new URL(grant).origin,
                address: "http://localhost:5173/",
              },
            });
          });
          const browserUrl = new URL(page.url());
          browserUrl.searchParams.set("nativeBrowser", "1");
          await page.goto(browserUrl.href);
          const commands = () =>
            page.evaluate(
              () =>
                (window as unknown as { nativeBrowserCommands: Record<string, unknown>[] })
                  .nativeBrowserCommands,
            );
          await eventually(async () =>
            expect(await commands()).toContainEqual({
              type: "html",
              html: expect.stringContaining('href="#preview"'),
            }),
          );
          expect(await page.getByTitle("HTML 미리보기", { exact: true }).count()).toBe(0);
          const viewport = page.locator('[data-slot="native-browser-viewport"]');
          await eventually(async () => {
            const bounds = (await commands()).findLast((action) => action.type === "layout")
              ?.bounds as { height: number } | null | undefined;
            const available = await viewport.evaluate(
              (node) => node.parentElement?.parentElement?.getBoundingClientRect().height ?? 0,
            );
            expect(bounds?.height ?? 0).toBeGreaterThan(available * 0.8);
          });
          const address = page.getByRole("textbox", { name: "웹 미리보기 주소" });
          await address.fill("https://example.test/docs?token=local#heading");
          await address.press("Enter");
          await eventually(async () =>
            expect(await commands()).toContainEqual({
              type: "navigate",
              url: "https://example.test/docs?token=local#heading",
            }),
          );
          await eventually(async () => expect(saved).toBe("https://example.test/docs"));
          await page.reload();
          await eventually(async () =>
            expect(await commands()).toContainEqual({
              type: "navigate",
              url: "https://example.test/docs",
            }),
          );
          expect(await address.inputValue()).toBe("https://example.test/docs");
          const togglePane = page.getByRole("button", { name: "패널 숨김 전환" });
          await togglePane.click();
          await address.waitFor({ state: "hidden" });
          saved = "https://second.example.test/reading";
          await togglePane.click();
          await eventually(async () =>
            expect(await commands()).toContainEqual({
              type: "navigate",
              url: "https://second.example.test/reading",
            }),
          );
          expect(await address.inputValue()).toBe("https://second.example.test/reading");
          await page.evaluate(() => {
            Object.defineProperty(document, "hidden", { configurable: true, value: true });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          saved = "https://account.example.test/reading";
          await page.evaluate(() => {
            Reflect.deleteProperty(document, "hidden");
            document.dispatchEvent(new Event("visibilitychange"));
          });
          await eventually(async () =>
            expect(await address.inputValue()).toBe("https://account.example.test/login"),
          );
          expect(saved).toBe("https://account.example.test/reading");
          await togglePane.click();
          await address.waitFor({ state: "hidden" });
          const unchangedResume = page.waitForResponse(
            (response) =>
              response.url().includes("/__stoa_fixture__/preview-address/") &&
              response.request().method() === "GET",
          );
          await togglePane.click();
          await unchangedResume;
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
          expect(
            (await commands()).filter(
              (action) =>
                action.type === "navigate" && action.url === "https://account.example.test/reading",
            ),
          ).toHaveLength(1);
          expect(await address.inputValue()).toBe("https://account.example.test/login");
          failWrite = true;
          await address.fill("https://example.test/retry");
          await address.press("Enter");
          await page.getByText("미리보기 주소를 Host에 저장하지 못했습니다.").waitFor();
          await togglePane.click();
          await address.waitFor({ state: "hidden" });
          failWrite = false;
          await togglePane.click();
          await eventually(async () => expect(saved).toBe("https://example.test/retry"));
          expect(await address.inputValue()).toBe("https://example.test/retry");
          await eventually(async () =>
            expect(
              (await commands()).findLast((action) => action.type === "layout")?.bounds,
            ).not.toBeNull(),
          );
          await page.evaluate(() => {
            const dialog = document.createElement("div");
            dialog.id = "test-modal";
            dialog.setAttribute("role", "dialog");
            document.body.append(dialog);
          });
          await eventually(async () =>
            expect(
              (await commands()).findLast((action) => action.type === "layout")?.bounds,
            ).toBeNull(),
          );
          await page.evaluate(() => document.getElementById("test-modal")?.remove());
          await eventually(async () =>
            expect(
              (await commands()).findLast((action) => action.type === "layout")?.bounds,
            ).not.toBeNull(),
          );
          await address.fill("https://unsupported.example.test/");
          await address.press("Enter");
          await eventually(async () => {
            expect(await page.getByText("주소를 열 수 없습니다.").isVisible()).toBe(true);
            expect(
              (await commands()).findLast((action) => action.type === "layout")?.bounds,
            ).toBeNull();
          });
          await address.fill("localhost:5173");
          await address.press("Enter");
          await eventually(async () =>
            expect(await commands()).toContainEqual({ type: "navigate", url: grant }),
          );
          expect(requests).toEqual([
            { url: "http://localhost:5173/", embedded: false, nativePane: true },
          ]);
          expect(await page.getByTitle("Host 웹 미리보기", { exact: true }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByRole("textbox", { name: "웹 미리보기 주소" }) },
      ));

    test("an HTML link opens the browser address bar instead of a source editor", () =>
      withFixture(
        profile,
        fileState("preview/links.md"),
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("link", { name: "계획 HTML" }));
          const address = page.getByRole("textbox", { name: "웹 미리보기 주소" });
          await address.waitFor();
          expect(await address.inputValue()).toBe("/fixture/preview/plan.html");
          expect(await page.getByRole("button", { name: "소스 열기" }).count()).toBe(1);
          expect(await page.getByRole("textbox", { name: /소스 편집기/ }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByRole("heading", { name: "링크 문서" }) },
      ));

    test("an HTML file runs its local assets in a sandbox and switches to its source", () =>
      withFixture(
        profile,
        fileState("preview/plan.html"),
        async (fixture) => {
          const { page } = fixture;
          const address = page.getByRole("textbox", { name: "웹 미리보기 주소" });
          expect(await address.inputValue()).toBe("/fixture/preview/plan.html");
          const browser = page.frameLocator('iframe[title="HTML 미리보기"]');
          const frame = browser.locator('iframe[title="HTML"]');
          const document = browser.frameLocator('iframe[title="HTML"]');
          expect(await frame.getAttribute("sandbox")).toBe("allow-scripts");
          await document.getByText("스크립트 실행 및 격리 확인").waitFor();
          const heading = document.getByRole("heading", { name: "계획 페이지" });
          expect(await heading.evaluate((element) => getComputedStyle(element).color)).toBe(
            "rgb(20, 100, 150)",
          );
          expect(
            await heading.evaluate((element) => getComputedStyle(element).backgroundImage),
          ).toStartWith('url("data:image/png;');
          const picture = document.getByRole("img", { name: "계획 그림" });
          await eventually(async () =>
            expect(
              await picture.evaluate((element: HTMLImageElement) => element.naturalWidth),
            ).toBeGreaterThan(0),
          );
          expect(await document.getByText("폴더 밖 스크립트 실행").count()).toBe(0);
          const reads = () => fixture.protocol("file_explorer_request");
          expect((await reads()).map((request) => request.path)).not.toContain("../outside.js");
          await fixture.press(page.getByRole("button", { name: "새로고침", exact: true }));
          await eventually(async () =>
            expect((await reads()).filter((request) => request.path === "plan.js")).toHaveLength(2),
          );
          await document.getByText("스크립트 실행 및 격리 확인").waitFor();
          await address.fill("file:///fixture/preview/second.html");
          await address.press("Enter");
          await document.getByRole("heading", { name: "두 번째 HTML 문서" }).waitFor();
          await fixture.press(page.getByRole("button", { name: "뒤로", exact: true }));
          await document.getByRole("heading", { name: "계획 페이지" }).waitFor();
          await fixture.press(page.getByRole("button", { name: "앞으로", exact: true }));
          await document.getByRole("heading", { name: "두 번째 HTML 문서" }).waitFor();
          await fixture.press(page.getByRole("button", { name: "뒤로", exact: true }));
          await document.getByRole("heading", { name: "계획 페이지" }).waitFor();
          await fixture.press(page.getByRole("button", { name: "소스 열기", exact: true }));
          expect(await fixture.navigations()).toEqual([
            {
              target: { kind: "file", path: "/fixture/preview/plan.html", view: "source" },
              cwd: "/fixture",
            },
          ]);
          await page.getByText(/<h1>계획 페이지<\/h1>/).waitFor();
          expect(await page.getByTitle("HTML 미리보기", { exact: true }).count()).toBe(0);
        },
        { ready: ({ page }) => page.getByTitle("HTML 미리보기", { exact: true }) },
      ));

    test("HTML source remains available when Android cannot isolate the preview frame", () =>
      withFixture(
        profile,
        fileState("preview/plan.html"),
        async (fixture) => {
          const { page } = fixture;
          await page.addInitScript(() =>
            Object.defineProperty(window, "androidBridge", { value: {} }),
          );
          await page.reload();
          await page.getByText(/Stoa Android 앱과 Android System WebView/).waitFor();
          expect(await page.getByTitle("HTML 미리보기", { exact: true }).count()).toBe(0);
          await fixture.press(page.getByRole("button", { name: "소스 열기", exact: true }));
          await page.getByText(/<h1>계획 페이지<\/h1>/).waitFor();
        },
        { ready: ({ page }) => page.getByTitle("HTML 미리보기", { exact: true }) },
      ));

    test("an image file shows the image with its zoom controls", () =>
      withFixture(
        profile,
        fileState("preview/mark.png"),
        async (fixture) => {
          const { page } = fixture;
          const zoomIn = page.getByRole("button", { name: "확대" });
          const zoomOut = page.getByRole("button", { name: "축소" });
          const reset = page.getByRole("button", { name: "보기 초기화" });
          expect(await zoomOut.isDisabled()).toBe(true);
          expect(await reset.isDisabled()).toBe(true);
          const image = page.locator("img");
          await eventually(async () =>
            expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(
              320,
            ),
          );
          // The zoom controls show while the image is pointed at, or after a touch.
          if (fixture.touch) await image.tap();
          else await image.hover();
          await fixture.press(zoomIn);
          await eventually(async () => expect(await zoomOut.isEnabled()).toBe(true));
          expect(await reset.isEnabled()).toBe(true);
        },
        { ready: ({ page }) => page.getByRole("button", { name: "확대" }) },
      ));

    test("an audio file decrypts into a playable audio element", () =>
      withFixture(
        profile,
        fileState("preview/tone.wav"),
        async ({ page }) => {
          const audio = page.getByTestId("audio-file-preview");
          await audio.waitFor();
          await eventually(async () =>
            expect(
              await audio.evaluate((element: HTMLAudioElement) => element.readyState),
            ).toBeGreaterThanOrEqual(1),
          );
          expect(
            await audio.evaluate((element: HTMLAudioElement) => element.duration),
          ).toBeGreaterThan(0);
        },
        { ready: ({ page }) => page.getByTestId("media-file-preview") },
      ));

    test("a binary file says it has no preview and gives its size", () =>
      withFixture(
        profile,
        fileState("preview/data.bin"),
        async ({ page }) => {
          await page.getByText("2.0 KB", { exact: true }).waitFor();
        },
        {
          ready: ({ page }) =>
            page.getByText("이 바이너리 파일은 미리 볼 수 없습니다", { exact: true }),
        },
      ));

    test("a growing file keeps edits until a confirmed reload switches to read-only", () =>
      withFixture(
        profile,
        fileState("preview/growing.log"),
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "쓰기 막기" }));
          await fixture.press(page.getByText("start of log", { exact: true }));
          await page.keyboard.press("End");
          await page.keyboard.type(" draft");
          await page.getByText("start of log draft", { exact: true }).waitFor();
          await fixture.press(page.getByRole("button", { name: "디스크에서 바꾸기" }));
          const alert = page.getByRole("alert").filter({ hasText: "디스크에서 변경됨" });
          await alert.waitFor();
          expect(await editorText(fixture)).toContain("start of log draft");
          expect(await alert.getByRole("button", { name: "덮어쓰기" }).count()).toBe(0);
          await fixture.press(alert.getByRole("button", { name: "새로고침" }));
          const dialog = page.getByRole("alertdialog", {
            name: "디스크에서 다시 로드하시겠습니까?",
          });
          await fixture.pressSettled(dialog.getByRole("button", { name: "새로고침" }));
          await page
            .getByRole("textbox", { name: "preview/growing.log 소스", exact: true })
            .waitFor();
          await page.getByText("70002 라인", { exact: true }).waitFor();
          expect(await editorText(fixture)).not.toContain("draft");
        },
        { ready: ({ page }) => page.getByText("start of log", { exact: true }) },
      ));

    test("a text file above 1 MiB is shown read-only, and its find offers no replace", () =>
      withFixture(
        profile,
        fileState("preview/large.log"),
        async (fixture) => {
          const { page } = fixture;
          await page.getByText("70001 라인", { exact: true }).waitFor();
          expect(await page.getByText(/^줄 \d+, 열 \d+$/).count()).toBe(0);
          await page.getByRole("textbox", { name: "preview/large.log 소스" }).waitFor();
          await fixture.press(page.getByText("line 1 of the log", { exact: true }));
          await page.keyboard.type("x");
          expect(await page.getByText("xline 1 of the log").count()).toBe(0);
          await page.keyboard.press(await findShortcut(fixture));
          await page.getByRole("textbox", { name: "패널에서 찾기" }).waitFor();
          expect(await page.getByRole("button", { name: "바꾸기 표시 전환" }).count()).toBe(0);
          expect(await fixture.protocol("fs.file.write.request")).toEqual([]);
        },
        { ready: ({ page }) => page.getByText("line 1 of the log", { exact: true }) },
      ));

    test("a file too large to show says so with its size", () =>
      withFixture(
        profile,
        fileState("preview/huge.log"),
        async ({ page }) => {
          await page.getByText("60.0 MB", { exact: true }).waitFor();
        },
        {
          ready: ({ page }) =>
            page.getByText("미리보기 용량 제한을 초과한 파일입니다", { exact: true }),
        },
      ));

    test("a missing file says so, and 다시 시도 looks again", () =>
      withFixture(
        profile,
        fileState("preview/missing.ts"),
        async (fixture) => {
          const { page } = fixture;
          const before = (await fixture.protocol("fs.file.subscribe.request")).length;
          await fixture.press(page.getByRole("button", { name: "다시 시도" }));
          await eventually(async () =>
            expect((await fixture.protocol("fs.file.subscribe.request")).length).toBeGreaterThan(
              before,
            ),
          );
          await page.getByText("해당 경로에 파일이 없습니다", { exact: true }).waitFor();
        },
        { ready: ({ page }) => page.getByText("해당 경로에 파일이 없습니다", { exact: true }) },
      ));

    test("find steps with Enter and Shift+Enter and closes with Escape", () =>
      withFixture(
        profile,
        "file",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByText("export const retries = 3;"));
          await page.keyboard.press(await findShortcut(fixture));
          const query = page.getByRole("textbox", { name: "패널에서 찾기" });
          await query.waitFor();
          await page.keyboard.type("export");
          const status = page.getByRole("status", { name: "검색 결과" });
          // The first match after the caret is current; Enter and Shift+Enter step and wrap.
          await status.getByText(/^검색 결과 [12] \/ 2$/).waitFor();
          const first = await status.innerText();
          const other = first === "검색 결과 1 / 2" ? "검색 결과 2 / 2" : "검색 결과 1 / 2";
          await page.keyboard.press("Enter");
          await status.getByText(other).waitFor();
          await page.keyboard.press("Shift+Enter");
          await status.getByText(first).waitFor();
          await page.keyboard.type("x");
          await status.getByText("일치 항목 없음").waitFor();
          await page.keyboard.press("Escape");
          await query.waitFor({ state: "detached" });
        },
        sourceReady,
      ));

    // Compact screens show one Pane at a time, so only the desktop layout splits file Panes.
    if (profile.name !== "phone")
      test("in a Tab with two file Panes, the find shortcut opens find in the Pane with the cursor", () =>
        withFixture(
          profile,
          "file&split",
          async (fixture) => {
            const { page } = fixture;
            const first = page.getByRole("region", { name: "파일 패널 1" });
            const second = page.getByRole("region", { name: "파일 패널 2" });
            const find = (pane: typeof first) =>
              pane.getByRole("textbox", { name: "패널에서 찾기" }).count();
            await fixture.press(second.getByText("export function layoutFor(height: number) {"));
            await page.keyboard.press(await findShortcut(fixture));
            await second.getByRole("textbox", { name: "패널에서 찾기" }).waitFor();
            expect(await find(first)).toBe(0);
            await page.keyboard.press("Escape");
            await fixture.press(first.getByText("export const retries = 3;"));
            await page.keyboard.press(await findShortcut(fixture));
            await first.getByRole("textbox", { name: "패널에서 찾기" }).waitFor();
            expect(await find(second)).toBe(0);
          },
          {
            ready: ({ page }) =>
              page
                .getByRole("region", { name: "파일 패널 2" })
                .getByText("export function layoutFor(height: number) {"),
          },
        ));

    test("a CSV file opens in an editable table view, updates cells and rows, and saves explicitly", () =>
      withFixture(
        profile,
        fileState("preview/metrics.csv"),
        async (fixture) => {
          const { page } = fixture;
          await page.getByText("3행 · 3열", { exact: true }).waitFor();
          expect(
            await page
              .getByRole("button", { name: "표", exact: true })
              .getAttribute("aria-pressed"),
          ).toBe("true");
          const cell = page.locator('[data-table-cell="1:1"]');
          await cell.dblclick();
          const input = page.getByTestId("table-cell-input");
          await input.fill("5");
          await input.press("Enter");
          await page.getByLabel("저장되지 않은 변경사항").waitFor();
          expect(await writes(fixture, "preview/metrics.csv")).toEqual([]);
          await fixture.press(page.getByRole("button", { name: "행 추가", exact: true }));
          await page.getByText("4행 · 3열", { exact: true }).waitFor();
          await fixture.press(page.getByRole("button", { name: "저장", exact: true }));
          await eventually(async () =>
            expect((await writes(fixture, "preview/metrics.csv")).at(-1)).toBe(
              "이름,값,메모\n재시도,5,기본값\n타임아웃,10000,ms\n,,\n",
            ),
          );
          await fixture.press(page.getByRole("button", { name: "소스", exact: true }));
          await page.getByText("재시도,5,기본값").waitFor();
        },
        { ready: ({ page }) => page.getByTestId("delimited-table-panel") },
      ));

    test("with Vim key bindings the toolbar shows the mode, and :w, :q, :wq work", () =>
      withFixture(
        profile,
        "settings",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("switch", { name: "Vim 키 바인딩" }));
          await eventually(async () =>
            expect(await page.getByRole("switch", { name: "Vim 키 바인딩" }).isChecked()).toBe(
              true,
            ),
          );
          await fixture.goto("file", sourceReady.ready);
          await page.getByText("NORMAL", { exact: true }).waitFor();
          await fixture.press(page.getByText("export const retries = 3;"));
          await page.keyboard.press("i");
          await page.getByText("INSERT", { exact: true }).waitFor();
          await page.keyboard.type("// ");
          await page.keyboard.press("Escape");
          await page.getByText("NORMAL", { exact: true }).waitFor();

          // :q refuses to close while there are unsaved changes
          await page.keyboard.type(":q");
          await page.keyboard.press("Enter");
          await page.getByText(/저장하지 않은 변경사항이 있습니다/).waitFor();

          // :w saves without closing
          await page.keyboard.type(":w");
          await page.keyboard.press("Enter");
          await eventually(async () => expect(await writes(fixture)).toHaveLength(1));
          await page.getByLabel("파일 편집기 · clean").waitFor();

          // :wq saves another edit and closes the file Pane
          await page.keyboard.press("i");
          await page.keyboard.type("v");
          await page.keyboard.press("Escape");
          await page.keyboard.type(":wq");
          await page.keyboard.press("Enter");
          await eventually(async () => expect(await writes(fixture)).toHaveLength(2));
          await page.getByTestId("workspace-file-pane").waitFor({ state: "detached" });
        },
        { ready: ({ page }) => page.getByRole("switch", { name: "Vim 키 바인딩" }) },
      ));
  });
