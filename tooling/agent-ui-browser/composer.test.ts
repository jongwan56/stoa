import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const sentTexts = async (fixture: Fixture) =>
  (await fixture.sends()).map((send) => (send.args as [{ text: string }])[0].text);

async function type(fixture: Fixture, text: string) {
  await fixture.press(fixture.composer());
  await fixture.page.keyboard.type(text);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} composer`, () => {
    test("the send button sends the typed message and clears the field", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        await type(fixture, "설정을 확인해 주세요");
        await fixture.press(fixture.page.getByRole("button", { name: "메시지 보내기" }));
        await eventually(async () =>
          expect(await sentTexts(fixture)).toEqual(["설정을 확인해 주세요"]),
        );
        expect(await fixture.composer().inputValue()).toBe("");
      }));

    test("Shift+Enter adds a line", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        await type(fixture, "첫 줄");
        await fixture.page.keyboard.press("Shift+Enter");
        await fixture.page.keyboard.type("둘째 줄");
        expect(await fixture.composer().inputValue()).toBe("첫 줄\n둘째 줄");
        expect(await fixture.sends()).toEqual([]);
      }));

    test(
      profile.name === "phone"
        ? "a hardware Enter adds a line on the compact layout"
        : "a hardware Enter sends",
      () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await type(fixture, "엔터로 보내기");
          await fixture.page.keyboard.press("Enter");
          if (profile.name === "phone") {
            expect(await fixture.composer().inputValue()).toBe("엔터로 보내기\n");
            expect(await fixture.sends()).toEqual([]);
          } else
            await eventually(async () =>
              expect(await sentTexts(fixture)).toEqual(["엔터로 보내기"]),
            );
        }),
    );

    test("an Enter that commits an IME composition does not send", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        await fixture.press(fixture.composer());
        await fixture.composeWithEnter("한");
        expect(await fixture.composer().inputValue()).toBe("한");
        await Bun.sleep(300);
        expect(await fixture.sends()).toEqual([]);
      }));

    if (profile.touch)
      test("an on-screen keyboard's Enter adds a line", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await type(fixture, "첫 줄");
          await fixture.onScreenEnter();
          await fixture.page.keyboard.type("둘째 줄");
          expect(await fixture.composer().inputValue()).toBe("첫 줄\n둘째 줄");
          await Bun.sleep(300);
          expect(await fixture.sends()).toEqual([]);
        }));
    else
      test("an Enter without a physical key code still sends with a mouse", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          await type(fixture, "보내기");
          await fixture.onScreenEnter();
          await eventually(async () => expect(await sentTexts(fixture)).toEqual(["보내기"]));
        }));

    test("a message sent while the agent runs steers its turn", () =>
      withFixture(profile, "running", async (fixture) => {
        await type(fixture, "테스트 하나만 돌려");
        await fixture.press(fixture.page.getByRole("button", { name: "보내고 지시 추가" }));
        await eventually(async () =>
          expect(await sentTexts(fixture)).toEqual(["테스트 하나만 돌려"]),
        );
        expect(await fixture.composer().inputValue()).toBe("");
      }));

    if (!profile.touch)
      test("Ctrl+Enter queues a message while the agent runs, to edit or send later", () =>
        withFixture(profile, "running", async (fixture) => {
          const { page } = fixture;
          await type(fixture, "다음에 할 일");
          await page.keyboard.press("Control+Enter");
          await page.getByRole("button", { name: "대기 중인 메시지를 지금 보내기" }).waitFor();
          await page.getByText("다음에 할 일").waitFor();
          expect(await fixture.composer().inputValue()).toBe("");
          expect(await fixture.sends()).toEqual([]);
          await page.getByRole("button", { name: "대기 중인 메시지를 지금 보내기" }).click();
          await eventually(async () => expect(await sentTexts(fixture)).toEqual(["다음에 할 일"]));
        }));

    test("the stop button cancels the running turn", () =>
      withFixture(profile, "running", async (fixture) => {
        await fixture.press(fixture.page.getByRole("button", { name: "에이전트 중단" }));
        await fixture.request((request) => request.type === "cancel_agent_request", "cancel");
        await fixture.page
          .getByRole("button", { name: "에이전트 중단" })
          .waitFor({ state: "detached" });
      }));

    test("an attached file shows as a pill that can be removed or sent", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        const attach = async (name: string) => {
          await fixture.press(page.getByRole("button", { name: "첨부 추가" }));
          const upload = page.getByRole("menuitem", { name: "파일 업로드" });
          await upload.waitFor();
          await fixture.settled(upload);
          const chooser = await fixture.fileChooser(() => fixture.press(upload));
          await chooser.setFiles({ name, mimeType: "text/plain", buffer: Buffer.from("log\n") });
          await upload.waitFor({ state: "detached" });
          await page.getByRole("button", { name }).waitFor();
        };
        // The remove button shows on the compact layout and on hover; a wide touch screen has
        // neither, so the tablet only attaches and sends.
        if (profile.name !== "tablet") {
          await attach("버릴 로그.txt");
          if (!fixture.touch) await page.getByRole("button", { name: "버릴 로그.txt" }).hover();
          await fixture.press(page.getByRole("button", { name: "파일 첨부 해제" }));
          await page.getByRole("button", { name: "버릴 로그.txt" }).waitFor({ state: "detached" });
        }
        await attach("보낼 로그.txt");
        expect(await fixture.protocol("uploadStart")).toEqual([]);
        await fixture.press(page.getByRole("button", { name: "메시지 보내기" }));
        const send = await eventually(async () => {
          const [send] = await fixture.sends();
          if (!send) throw new Error("No send yet");
          return send;
        });
        // Only the file still attached when sending reaches the Host.
        const uploads = (await fixture.protocol("uploadStart")).map(
          (upload) => upload.attachment as { id: string; name: string },
        );
        expect(uploads).toHaveLength(1);
        const kept = uploads.find((attachment) => attachment.name === "보낼 로그.txt");
        expect(kept).toBeDefined();
        expect((send.args as [{ wireAttachments: unknown[] }])[0].wireAttachments).toEqual([
          expect.objectContaining({ type: "uploaded_file", id: kept?.id }),
        ]);
        await page.getByRole("button", { name: "보낼 로그.txt" }).waitFor({ state: "detached" });
      }));

    test("/ lists the agent's commands and Stoa's original actions", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await type(fixture, "/");
        const review = page.getByLabel(/^\/review/);
        await review.waitFor();
        await page.getByLabel(/^\/clear/).waitFor();
        await fixture.press(review);
        await eventually(async () =>
          expect(await fixture.composer().inputValue()).toMatch(/^\/review\s/),
        );
      }));

    test("/ inside a message lists all of Claude Code's commands, as its CLI does", () =>
      withFixture(profile, "claude-speed-settings", async (fixture) => {
        const { page } = fixture;
        await type(fixture, "please /rev");
        const review = page.getByLabel(/^\/review/);
        await review.waitFor();
        await fixture.press(review);
        await eventually(async () =>
          expect(await fixture.composer().inputValue()).toMatch(/^please \/review\s/),
        );
      }));

    test("/ inside a Codex message lists nothing, as its CLI does", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await type(fixture, "please /rev");
        await Bun.sleep(500);
        expect(await page.getByLabel(/^\/review/).count()).toBe(0);
        expect(await page.getByText("조건에 맞는 명령이 없습니다").count()).toBe(0);
      }));

    test("@ suggests workspace files and inserts the chosen path", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await type(fixture, "@conf");
        const file = page.getByText("src/config.ts", { exact: true });
        await file.waitFor();
        await fixture.request(
          (request) => request.type === "directory_suggestions_request" && request.query === "conf",
          "file search",
        );
        await fixture.press(file);
        await eventually(async () =>
          expect(await fixture.composer().inputValue()).toContain("src/config.ts"),
        );
      }));

    if (profile.touch) {
      test("an open keyboard leaves the field, attachment and send while the toolbar folds", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          const model = page.getByRole("button", { name: /^모델 선택/ });
          await model.waitFor();
          await type(fixture, "키보드가 열린 채 보내기");
          const field = await fixture.composer().elementHandle();
          await fixture.openKeyboard();
          await eventually(async () => expect(await model.count()).toBe(0));
          expect(
            await page.getByRole("button", { name: /^모델 선택/, includeHidden: true }).count(),
          ).toBe(1);
          expect(await fixture.hittable(page.getByRole("button", { name: "첨부 추가" }))).toBe(
            true,
          );
          const send = page.getByRole("button", { name: "메시지 보내기" });
          expect(await fixture.hittable(send)).toBe(true);
          // The field keeps its element and focus, so the keyboard stays up.
          expect(await field?.evaluate((element) => document.activeElement === element)).toBe(true);
          await fixture.press(send);
          await eventually(async () =>
            expect(await sentTexts(fixture)).toEqual(["키보드가 열린 채 보내기"]),
          );
          expect(await field?.evaluate((element) => document.activeElement === element)).toBe(true);
          await fixture.onScreenEnter();
          await page.keyboard.insertText("다음 메시지");
          expect(await fixture.composer().inputValue()).toBe("\n다음 메시지");
          await fixture.closeKeyboard();
          await model.waitFor();
        }));

      test("the attachment menu pressed with the keyboard open opens once it closes", () =>
        withFixture(profile, "reasoning", async (fixture) => {
          const { page } = fixture;
          await fixture.press(fixture.composer());
          await fixture.openKeyboard();
          await fixture.press(page.getByRole("button", { name: "첨부 추가" }));
          await Bun.sleep(300);
          expect(await page.getByRole("menuitem").count()).toBe(0);
          await fixture.closeKeyboard();
          const upload = page.getByRole("menuitem", { name: "파일 업로드" });
          await upload.waitFor();
          await fixture.settled(upload);
          expect(await fixture.hittable(upload)).toBe(true);
        }));
    }
  });
