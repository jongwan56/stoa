import { describe, expect, test } from "bun:test";
import {
  chooseRowAction,
  clipboard,
  enter,
  entryRequests,
  filesReady,
  nameField,
  noEntryRequest,
  rowNames,
  selectedNames,
  targets,
} from "./explorer-helpers";
import { eventually, selectedProfiles, withFixture } from "./harness";

for (const profile of selectedProfiles())
  describe(`${profile.name} file explorer mutations`, () => {
    test("새 파일 names a file in a field, which Enter creates on the Host and opens", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "새 파일", exact: true }));
          const field = await nameField(page, "파일 이름");
          // Names are taken as typed, without the system's typing assistance.
          expect(await field.evaluate((element: HTMLInputElement) => element.autocapitalize)).toBe(
            "none",
          );
          expect(await field.getAttribute("autocorrect")).toBe("off");
          await page.keyboard.type("notes.md");
          await enter(fixture);
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "notes.md" }]),
          );
          const created = await entryRequests(fixture, "create");
          expect(created.map(({ parentPath, name, kind }) => ({ parentPath, name, kind }))).toEqual(
            [{ parentPath: ".", name: "notes.md", kind: "file" }],
          );
        },
        filesReady,
      ));

    test("새 폴더 names a folder that Enter creates, and it joins the list", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "새 폴더", exact: true }));
          await nameField(page, "폴더 이름");
          await page.keyboard.type("notes");
          await enter(fixture);
          await eventually(async () =>
            expect(await rowNames(page)).toEqual([
              "docs",
              "notes",
              "src",
              "My Report.md",
              "sample.md",
            ]),
          );
          const created = await entryRequests(fixture, "create");
          expect(created.map(({ parentPath, name, kind }) => ({ parentPath, name, kind }))).toEqual(
            [{ parentPath: ".", name: "notes", kind: "directory" }],
          );
          expect(await targets(fixture)).toEqual([]);
          expect(await page.getByRole("textbox", { name: "폴더 이름" }).count()).toBe(0);
        },
        filesReady,
      ));

    test("a folder's menu creates a file inside the folder", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await chooseRowAction(fixture, "docs", "새 파일");
          await nameField(page, "파일 이름");
          // The folder opens to show where the file goes.
          await page.getByText("retries.md", { exact: true }).waitFor();
          await page.keyboard.type("todo.md");
          await enter(fixture);
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "docs/todo.md" }]),
          );
          const created = await entryRequests(fixture, "create");
          expect(created.map(({ parentPath, name }) => ({ parentPath, name }))).toEqual([
            { parentPath: "docs", name: "todo.md" },
          ]);
        },
        filesReady,
      ));

    test("Escape or an empty name drops a new entry, and leaving the field creates it once", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "새 파일", exact: true }));
          await nameField(page, "파일 이름");
          await page.keyboard.type("draft.md");
          await page.keyboard.press("Escape");
          await page.getByRole("textbox", { name: "파일 이름" }).waitFor({ state: "detached" });
          await fixture.press(page.getByRole("button", { name: "새 폴더", exact: true }));
          await nameField(page, "폴더 이름");
          await enter(fixture);
          await page.getByRole("textbox", { name: "폴더 이름" }).waitFor({ state: "detached" });
          await noEntryRequest(fixture, "create");
          expect(await rowNames(page)).toEqual(["docs", "src", "My Report.md", "sample.md"]);
          await fixture.press(page.getByRole("button", { name: "새 폴더", exact: true }));
          await nameField(page, "폴더 이름");
          await page.keyboard.type("later");
          await page.keyboard.press("Tab");
          await eventually(async () => expect(await rowNames(page)).toContain("later"));
          await page.waitForTimeout(300);
          expect((await entryRequests(fixture, "create")).map(({ name }) => name)).toEqual([
            "later",
          ]);
        },
        filesReady,
      ));

    test("Korean composed through an IME names a new file once", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "새 파일", exact: true }));
          const field = await nameField(page, "파일 이름");
          // The Enter that ends the composition does not create the file.
          await fixture.composeWithEnter("메모");
          await page.waitForTimeout(300);
          expect(await field.inputValue()).toBe("메모");
          expect(await entryRequests(fixture, "create")).toEqual([]);
          await page.keyboard.type(".md");
          await enter(fixture);
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "메모.md" }]),
          );
          await page.waitForTimeout(300);
          expect((await entryRequests(fixture, "create")).map(({ name }) => name)).toEqual([
            "메모.md",
          ]);
        },
        filesReady,
      ));

    test("이름 바꾸기 preselects the name, and Enter renames the folder in the list", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await chooseRowAction(fixture, "docs", "이름 바꾸기");
          const field = await nameField(page, "폴더 이름");
          expect(await field.inputValue()).toBe("docs");
          await eventually(async () =>
            expect(
              await field.evaluate((element: HTMLInputElement) => [
                element.selectionStart,
                element.selectionEnd,
              ]),
            ).toEqual([0, 4]),
          );
          await page.keyboard.type("guides");
          await enter(fixture);
          await eventually(async () =>
            expect(await rowNames(page)).toEqual(["guides", "src", "My Report.md", "sample.md"]),
          );
          const renamed = await entryRequests(fixture, "rename");
          expect(renamed.map(({ path, name }) => ({ path, name }))).toEqual([
            { path: "docs", name: "guides" },
          ]);
        },
        filesReady,
      ));

    test("renaming a file opens it under its new name", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await chooseRowAction(fixture, "sample.md", "이름 바꾸기");
          const field = await nameField(page, "파일 이름");
          await eventually(async () =>
            expect(
              await field.evaluate((element: HTMLInputElement) => [
                element.selectionStart,
                element.selectionEnd,
              ]),
            ).toEqual([0, "sample.md".length]),
          );
          await page.keyboard.type("memo.md");
          await enter(fixture);
          await eventually(async () =>
            expect(await targets(fixture)).toEqual([{ kind: "file", path: "memo.md" }]),
          );
          const renamed = await entryRequests(fixture, "rename");
          expect(renamed.map(({ path, name }) => ({ path, name }))).toEqual([
            { path: "sample.md", name: "memo.md" },
          ]);
        },
        filesReady,
      ));

    test("복제 adds a copy beside the file and selects it", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await chooseRowAction(fixture, "sample.md", "복제");
          await eventually(async () =>
            expect(await selectedNames(page)).toEqual(["sample copy.md"]),
          );
          expect(await rowNames(page)).toEqual([
            "docs",
            "src",
            "My Report.md",
            "sample copy.md",
            "sample.md",
          ]);
          const duplicated = await entryRequests(fixture, "duplicate");
          expect(duplicated.map(({ path }) => path)).toEqual(["sample.md"]);
        },
        filesReady,
      ));

    test("deleting a folder asks first, keeps it on 취소 and deletes it on 삭제", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await chooseRowAction(fixture, "docs", "삭제");
          let question = page.getByRole("alertdialog");
          await question.getByText("폴더를 삭제할까요?", { exact: true }).waitFor();
          await question
            .getByText("“docs”을 삭제하면 디스크에서 영구 제거됩니다.", { exact: true })
            .waitFor();
          await fixture.press(question.getByRole("button", { name: "취소" }));
          await question.waitFor({ state: "detached" });
          await noEntryRequest(fixture, "delete");
          expect(await rowNames(page)).toContain("docs");
          await chooseRowAction(fixture, "docs", "삭제");
          question = page.getByRole("alertdialog");
          await fixture.press(question.getByRole("button", { name: "삭제" }));
          await eventually(async () =>
            expect(await rowNames(page)).toEqual(["src", "My Report.md", "sample.md"]),
          );
          const deleted = await entryRequests(fixture, "delete");
          expect(deleted.map(({ path }) => path)).toEqual(["docs"]);
        },
        filesReady,
      ));

    test("경로 복사 and 상대 경로 복사 copy the absolute and workspace paths", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByText("docs", { exact: true }));
          await page.getByText("retries.md", { exact: true }).waitFor();
          await chooseRowAction(fixture, "retries.md", "경로 복사");
          await eventually(async () =>
            expect(await clipboard(page)).toBe("/fixture/docs/retries.md"),
          );
          await chooseRowAction(fixture, "retries.md", "상대 경로 복사");
          await eventually(async () => expect(await clipboard(page)).toBe("docs/retries.md"));
        },
        filesReady,
      ));

    test("a file's 다운로드 asks the Host for that file", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          await chooseRowAction(fixture, "sample.md", "다운로드");
          const request = await fixture.request(
            (received) => received.type === "file_download_token_request",
            "download token request",
          );
          expect(request.path).toBe("sample.md");
        },
        filesReady,
      ));

    test("what the Host refuses shows as a toast", () =>
      withFixture(
        profile,
        "files",
        async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: "새 폴더", exact: true }));
          await nameField(page, "폴더 이름");
          await page.keyboard.type("docs");
          await enter(fixture);
          // The toast's visible line; a screen reader copy of it follows a frame later.
          await page
            .getByTestId("app-toast-message")
            .getByText('"docs" already exists', { exact: true })
            .waitFor();
          expect(await rowNames(page)).toEqual(["docs", "src", "My Report.md", "sample.md"]);
        },
        filesReady,
      ));
  });
