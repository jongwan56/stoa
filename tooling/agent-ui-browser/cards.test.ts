import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The answers the Pane sent to the fixture Host's pending permission `requestId`. */
async function responses(fixture: Fixture, requestId: string) {
  return (await fixture.protocol("agent_permission_response"))
    .filter((request) => request.requestId === requestId)
    .map((request) => request.response as Record<string, unknown>);
}

/** The one answer the Pane sent to `requestId`, once it has. */
async function response(fixture: Fixture, requestId: string) {
  return eventually(async () => {
    const [answer, ...more] = await responses(fixture, requestId);
    if (!answer) throw new Error(`No answer to ${requestId} yet`);
    expect(more).toEqual([]);
    return answer;
  });
}

const checked = (fixture: Fixture, role: "radio" | "checkbox" | "tab", name: string) =>
  fixture.page
    .getByRole(role, { name })
    .getAttribute(role === "tab" ? "aria-selected" : "aria-checked");

/** A one-pixel PNG, as a screenshot pasted into the composer would be. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==",
  "base64",
);

/** Attaches a file through the composer's attachment menu item `item`. */
async function attach(
  fixture: Fixture,
  item: string,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const { page } = fixture;
  await fixture.press(page.getByRole("button", { name: "첨부 추가" }));
  const entry = page.getByRole("menuitem", { name: item });
  await entry.waitFor();
  await fixture.settled(entry);
  const chooser = await fixture.fileChooser(() => fixture.press(entry));
  await chooser.setFiles(file);
  await entry.waitFor({ state: "detached" });
}

/** Presses a composer pill's remove button as its user reaches it: pointed at on a desktop, in
 * view on the phone's compact layout. A wide touch screen offers neither. */
async function removePill(fixture: Fixture, pill: string, remove: string) {
  const { page } = fixture;
  if (!fixture.touch) await page.getByRole("button", { name: pill }).hover();
  await fixture.press(page.getByRole("button", { name: remove }));
  await page.getByRole("button", { name: pill }).waitFor({ state: "detached" });
}

for (const profile of selectedProfiles())
  describe(`${profile.name} question, approval and plan cards`, () => {
    test("a Codex async question submits its choice while work stays running", () =>
      withFixture(profile, "question-async", async (fixture) => {
        const { page } = fixture;
        const group = page.getByRole("radiogroup", { name: "어떤 배치로 할까요?" });
        await fixture.press(group.getByRole("radio", { name: "가로" }));
        await page.getByRole("textbox", { name: "어떤 배치로 할까요?" }).waitFor();
        await fixture.press(page.getByRole("button", { name: "제출" }));
        const answer = await response(fixture, "async-question");
        expect(answer.behavior).toBe("allow");
        expect(answer.updatedInput).toMatchObject({ answers: { "1": "가로" } });
        await group.waitFor({ state: "detached" });
        await page.getByRole("button", { name: "에이전트 중단" }).waitFor();
      }));

    test("a question's tabs show the open question and move between them", () =>
      withFixture(profile, "questions", async (fixture) => {
        const { page } = fixture;
        await page.getByRole("tab", { name: "3개 중 1번째 질문" }).waitFor();
        expect(await checked(fixture, "tab", "3개 중 1번째 질문")).toBe("true");
        expect(await checked(fixture, "tab", "3개 중 3번째 질문")).toBe("false");
        await page.getByRole("tab", { name: "3개 중 2번째 질문" }).getByText("크기").waitFor();
        await fixture.press(page.getByRole("tab", { name: "3개 중 3번째 질문" }));
        await page.getByText("어떤 기능을 켤까요?").waitFor();
        expect(await checked(fixture, "tab", "3개 중 3번째 질문")).toBe("true");
        expect(await page.getByRole("button", { name: "제출" }).isDisabled()).toBe(true);
        await fixture.press(page.getByRole("tab", { name: "3개 중 1번째 질문" }));
        await page.getByText("어떤 색상을 사용할까요?").waitFor();
        const tabs = page.getByRole("tab");
        await page.keyboard.press("ArrowLeft");
        expect(await tabs.nth(2).evaluate((element) => element === document.activeElement)).toBe(
          true,
        );
        await page.getByRole("tabpanel", { name: "3개 중 3번째 질문" }).waitFor();
        await page.keyboard.press("ArrowRight");
        expect(await tabs.first().getAttribute("aria-selected")).toBe("true");
        await page.keyboard.press("End");
        expect(await tabs.last().getAttribute("aria-selected")).toBe("true");
        await page.keyboard.press("Home");
        expect(
          await tabs.evaluateAll((elements) => elements.map((element) => element.tabIndex)),
        ).toEqual([0, -1, -1]);
        await page.keyboard.press("Tab");
        expect(
          await page
            .getByRole("tabpanel")
            .evaluate((element) => element === document.activeElement),
        ).toBe(true);
      }));

    test("a single answer is chosen and unchosen in its group, beside its description", () =>
      withFixture(profile, "questions", async (fixture) => {
        const { page } = fixture;
        const group = page.getByRole("radiogroup", { name: "어떤 색상을 사용할까요?" });
        await group.getByRole("radio", { name: "파랑" }).waitFor();
        await group.getByText("기본 색상").waitFor();
        await group.getByText("대체 색상").waitFor();
        const next = page.getByRole("button", { name: "다음" });
        await fixture.press(page.getByRole("radio", { name: "파랑" }));
        expect(await checked(fixture, "radio", "파랑")).toBe("true");
        expect(await next.isDisabled()).toBe(false);
        await fixture.press(page.getByRole("radio", { name: "초록" }));
        expect(await checked(fixture, "radio", "파랑")).toBe("false");
        expect(await checked(fixture, "radio", "초록")).toBe("true");
        // A second press within the double-click time counts as a double click, which selects
        // text instead of answering.
        await page.waitForTimeout(600);
        await fixture.press(page.getByRole("radio", { name: "초록" }));
        expect(await checked(fixture, "radio", "초록")).toBe("false");
        expect(await next.isDisabled()).toBe(true);
        if (!fixture.touch) {
          // Double-clicking an option to select its words answers it once.
          await page.getByRole("radio", { name: "파랑" }).dblclick();
          expect(await checked(fixture, "radio", "파랑")).toBe("true");
        }
      }));

    test("several answers are checked and unchecked one by one", () =>
      withFixture(profile, "questions", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("tab", { name: "3개 중 3번째 질문" }));
        await page.getByText("작업이 끝나면 알림").waitFor();
        await fixture.press(page.getByRole("checkbox", { name: "알림" }));
        await fixture.press(page.getByRole("checkbox", { name: "자동 저장" }));
        expect(await checked(fixture, "checkbox", "알림")).toBe("true");
        expect(await checked(fixture, "checkbox", "자동 저장")).toBe("true");
        await page.waitForTimeout(600);
        await fixture.press(page.getByRole("checkbox", { name: "알림" }));
        expect(await checked(fixture, "checkbox", "알림")).toBe("false");
        expect(await checked(fixture, "checkbox", "자동 저장")).toBe("true");
      }));

    test("a typed answer moves on with Enter, and an option and typed text replace each other", () =>
      withFixture(profile, "question-text", async (fixture) => {
        const { page } = fixture;
        const name = page.getByRole("textbox", { name: "새 브랜치 이름을 정해 주세요." });
        expect(await name.getAttribute("placeholder")).toBe("답변을 입력하세요...");
        await fixture.press(name);
        await page.keyboard.type("fix/retries");
        await page.keyboard.press("Enter");
        await page.getByText("어디까지 바꿀까요?").waitFor();
        expect(await checked(fixture, "tab", "2개 중 2번째 질문")).toBe("true");
        const other = page.getByRole("textbox", { name: "어디까지 바꿀까요?" });
        expect(await other.getAttribute("placeholder")).toBe("기타...");
        await fixture.press(page.getByRole("radio", { name: "설정만" }));
        await fixture.press(other);
        await page.keyboard.type("문서만");
        expect(await checked(fixture, "radio", "설정만")).toBe("false");
        await fixture.press(page.getByRole("radio", { name: "설정과 문서" }));
        expect(await other.inputValue()).toBe("");
        await fixture.press(page.getByRole("button", { name: "제출" }));
        const answer = await response(fixture, "text-question");
        expect(answer.behavior).toBe("allow");
        expect((answer.updatedInput as { answers: unknown }).answers).toEqual({
          이름: "fix/retries",
          범위: "설정과 문서",
        });
        await page.getByText("어디까지 바꿀까요?").waitFor({ state: "detached" });
      }));

    test("a composed word and Shift+Enter stay in the answer; the last Enter submits it once", () =>
      withFixture(profile, "question-text", async (fixture) => {
        const { page } = fixture;
        const name = page.getByRole("textbox", { name: "새 브랜치 이름을 정해 주세요." });
        await fixture.press(name);
        await fixture.composeWithEnter("브랜치");
        await page.keyboard.press("Shift+Enter");
        expect(await name.inputValue()).toBe("브랜치");
        expect(await checked(fixture, "tab", "2개 중 1번째 질문")).toBe("true");
        // An on-screen keyboard's Enter, which reports no physical key, moves on as well.
        if (fixture.touch) await fixture.onScreenEnter();
        else await page.keyboard.press("Enter");
        const other = page.getByRole("textbox", { name: "어디까지 바꿀까요?" });
        await other.waitFor();
        await fixture.press(other);
        await page.keyboard.type("문서만");
        await page.keyboard.press("Enter");
        const answer = await response(fixture, "text-question");
        expect((answer.updatedInput as { answers: unknown }).answers).toEqual({
          이름: "브랜치",
          범위: "문서만",
        });
        await other.waitFor({ state: "detached" });
        expect(await responses(fixture, "text-question")).toHaveLength(1);
      }));

    test("a question that may stay blank submits at once and skips under its own name", () =>
      withFixture(profile, "question-optional", async (fixture) => {
        const { page } = fixture;
        const memo = page.getByRole("textbox", { name: "다음 작업에 남길 메모가 있나요?" });
        expect(await memo.getAttribute("placeholder")).toBe("메모를 적어 주세요");
        expect(await page.getByRole("button", { name: "제출" }).isDisabled()).toBe(false);
        expect(await page.getByRole("tablist").count()).toBe(0);
        await fixture.press(page.getByRole("button", { name: "건너뛰기" }));
        const answer = await response(fixture, "optional-question");
        expect(answer.behavior).toBe("allow");
        expect((answer.updatedInput as { answers: unknown }).answers).toEqual({ 메모: "" });
        await memo.waitFor({ state: "detached" });
      }));

    test("an answer the Host does not take says so and lets the user try again", () =>
      withFixture(profile, "question-failing", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("radio", { name: "진행" }));
        await fixture.press(page.getByRole("button", { name: "제출" }));
        await page
          .getByRole("alert")
          .getByText("응답을 보내지 못했습니다. 다시 선택해 주세요.")
          .waitFor();
        await eventually(async () =>
          expect(await page.getByRole("button", { name: "제출" }).isDisabled()).toBe(false),
        );
        expect(await page.getByRole("button", { name: "닫기" }).isDisabled()).toBe(false);
        expect(await checked(fixture, "radio", "진행")).toBe("true");
      }));

    test("approvals show what they ask about with the provider's actions or the Host's own", () =>
      withFixture(profile, "approvals", async (fixture) => {
        const { page } = fixture;
        const edit = page.getByRole("region", { name: "src/config.ts 편집", exact: true });
        await edit.waitFor();
        await page.getByText("재시도 횟수를 바꿉니다").waitFor();
        await page.getByText("+export const retries = 5;").waitFor();
        const mode = page.getByRole("region", { name: "모드 전환 승인", exact: true });
        await mode.getByRole("button", { name: "제안된 계획" }).waitFor();
        await mode.getByRole("button", { name: "세부 정보", expanded: true }).waitFor();
        await mode.getByText('"mode": "full-access"').waitFor();
        for (const name of ["거부", "수락", "허용", "이번 세션 동안 허용", "거절"])
          await page.getByRole("button", { name, exact: true }).waitFor();
        await fixture.press(page.getByRole("button", { name: "이번 세션 동안 허용" }));
        const answer = await response(fixture, "mode-approval");
        expect(answer).toMatchObject({ behavior: "allow", selectedActionId: "acceptForSession" });
        await mode.waitFor({ state: "detached" });
        await fixture.press(page.getByRole("button", { name: "수락" }));
        expect(await response(fixture, "edit-approval")).toMatchObject({
          behavior: "allow",
          selectedActionId: "accept",
        });
        await edit.waitFor({ state: "hidden" });
      }));

    test("an ACP agent's approval to write a new file names it and shows what it writes", () =>
      withFixture(profile, "acp-approval", async (fixture) => {
        const { page } = fixture;
        const card = page.getByRole("region", { name: "File notes.md" });
        await card.getByText("File notes.md", { exact: true }).waitFor();
        await card.getByText("notes.md", { exact: true }).waitFor();
        for (const line of ["+# Notes", "+hello from agy"]) await page.getByText(line).waitFor();
        expect(await page.getByText("표시할 파일 변경 사항이 없습니다").count()).toBe(0);
        await fixture.press(page.getByRole("button", { name: "Allow", exact: true }));
        expect(await response(fixture, "new-file-approval")).toMatchObject({
          behavior: "allow",
          selectedActionId: "allow",
        });
        await card.waitFor({ state: "detached" });
      }));

    test("a plan an approval proposes folds under its title", () =>
      withFixture(profile, "approvals", async (fixture) => {
        const { page } = fixture;
        const title = page.getByRole("button", { name: "제안된 계획" });
        const heading = page.getByRole("heading", { name: "전환 뒤 할 일" });
        await heading.waitFor();
        expect(await title.getAttribute("aria-expanded")).toBe("true");
        await fixture.press(title);
        await heading.waitFor({ state: "detached" });
        expect(await title.getAttribute("aria-expanded")).toBe("false");
        await page.getByRole("button", { name: "이번 세션 동안 허용" }).waitFor();
        await fixture.press(title);
        await heading.waitFor();
      }));

    test("a pending plan shows its description and folds while its actions stay", () =>
      withFixture(profile, "plan-outcomes", async (fixture) => {
        const { page } = fixture;
        const title = page.getByRole("button", { name: "계획", exact: true });
        const heading = page.getByRole("heading", { name: "알림 정리" });
        await heading.waitFor();
        await page.getByText("계획 모드를 마칩니다").waitFor();
        await fixture.press(title);
        await heading.waitFor({ state: "detached" });
        expect(await page.getByText("계획 모드를 마칩니다").count()).toBe(0);
        await fixture.press(page.getByRole("button", { name: "예, 편집 자동 승인" }));
        expect(await response(fixture, "described-plan")).toMatchObject({
          behavior: "allow",
          selectedActionId: "yes-acceptEdits",
        });
        await page
          .getByRole("button", { name: "아니요, 계속 계획" })
          .waitFor({ state: "detached" });
      }));

    test("approvals offer the choices each agent's CLI offers and send the one chosen", () =>
      withFixture(profile, "provider-approvals", async (fixture) => {
        const { page } = fixture;
        for (const name of [
          "예",
          "예, ~/src/stoa에서 mkdir 명령은 다시 묻지 않기",
          "아니요",
          "예, 진행",
          "예, `touch`(으)로 시작하는 명령은 다시 묻지 않기",
          "예, 이 세션에서 이 명령은 다시 묻지 않기",
          "아니요, 실행하지 않고 계속",
          "아니요, Codex에게 다르게 할 일을 알려 주기",
          "허용",
          "이 세션 동안 허용",
          "취소",
        ])
          await page.getByRole("button", { name, exact: true }).waitFor();
        await page.getByText("도구를 실행하고 이 세션 동안 이 선택을 기억합니다").waitFor();
        // A long choice wraps inside the card instead of running past it.
        const card = page.getByRole("region", { name: "명령 실행: touch approve-me.txt" });
        const button = card.getByRole("button", {
          name: "아니요, Codex에게 다르게 할 일을 알려 주기",
        });
        const cardBox = await card.boundingBox();
        const buttonBox = await button.boundingBox();
        if (!cardBox || !buttonBox) throw new Error("The approval has no layout");
        expect(cardBox.x + cardBox.width).toBeGreaterThanOrEqual(buttonBox.x + buttonBox.width);

        const field = page.getByRole("textbox", { name: "Claude에게 다르게 할 일을 알려 주세요" });
        await fixture.press(field);
        await field.fill("mkdir -p 대신 기존 폴더를 쓰세요");
        await field.press("Enter");
        expect(await response(fixture, "claude-command-approval")).toMatchObject({
          behavior: "deny",
          selectedActionId: "no",
          message: "mkdir -p 대신 기존 폴더를 쓰세요",
        });
        await field.waitFor({ state: "detached" });

        await fixture.press(
          page.getByRole("button", { name: "예, `touch`(으)로 시작하는 명령은 다시 묻지 않기" }),
        );
        expect(await response(fixture, "codex-command-approval")).toMatchObject({
          behavior: "allow",
          selectedActionId: "acceptWithExecpolicyAmendment",
        });
        await fixture.press(page.getByRole("button", { name: "취소", exact: true }));
        expect(await response(fixture, "codex-mcp-approval")).toMatchObject({
          behavior: "deny",
          selectedActionId: "cancel",
        });
      }));

    test("resolved plans say how they ended and stay open only while approved or undecided", () =>
      withFixture(profile, "plan-outcomes", async (fixture) => {
        const { page } = fixture;
        await fixture.press(page.getByRole("button", { name: "다른 도구 4개 호출" }));
        const approved = page.getByRole("button", { name: "승인된 계획" });
        await approved.waitFor();
        expect(await approved.getAttribute("aria-expanded")).toBe("true");
        await page.getByRole("heading", { name: "승인한 계획" }).waitFor();
        await page.getByRole("heading", { name: "세운 계획" }).waitFor();
        for (const [name, heading] of [
          ["거부된 계획", "거부한 계획"],
          ["취소된 계획", "취소한 계획"],
        ] as const) {
          const title = page.getByRole("button", { name });
          expect(await title.getAttribute("aria-expanded")).toBe("false");
          expect(await page.getByRole("heading", { name: heading }).count()).toBe(0);
          await fixture.press(title);
          await page.getByRole("heading", { name: heading }).waitFor();
          expect(await title.getAttribute("aria-expanded")).toBe("true");
        }
        await fixture.press(approved);
        await page.getByRole("heading", { name: "승인한 계획" }).waitFor({ state: "detached" });
      }));
  });

for (const profile of selectedProfiles())
  describe(`${profile.name} callouts and attachment pills`, () => {
    test("an archived agent offers to unarchive it in the composer's place", () =>
      withFixture(
        profile,
        "archived",
        async (fixture) => {
          const { page } = fixture;
          expect(await fixture.composer().count()).toBe(0);
          await fixture.press(page.getByRole("button", { name: "보관 해제" }));
          await fixture.request((request) => request.type === "refresh_agent_request", "refresh");
          // The fixture Host does not unarchive, so the callout reports its answer.
          await page.getByText("Unsupported fixture request refresh_agent_request").waitFor();
          await page.getByText("보관된 에이전트 세션").waitFor();
        },
        { ready: ({ page }) => page.getByText("보관된 에이전트 세션") },
      ));

    test("a subagent's Pane names its parent in the composer's place", () =>
      withFixture(
        profile,
        "subagent",
        async (fixture) => {
          const { page } = fixture;
          await page.getByText("상위 에이전트", { exact: true }).waitFor();
          await page.getByRole("button", { name: "상위 에이전트 열기" }).waitFor();
          expect(
            await fixture.hittable(page.getByRole("button", { name: "상위 에이전트 열기" })),
          ).toBe(true);
        },
        { ready: ({ page }) => page.getByText("가 높이 500px 미만에서 Composer를 접습니다.") },
      ));

    test("an attached image opens larger from its pill and can be removed", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await attach(fixture, "이미지 추가", {
          name: "화면.png",
          mimeType: "image/png",
          buffer: PNG,
        });
        const pill = page.getByRole("button", { name: "첨부한 이미지 보기" });
        await fixture.press(pill);
        const viewer = page.getByRole("dialog");
        await viewer.getByRole("img", { name: "첨부한 이미지 보기" }).waitFor();
        await page.keyboard.press("Escape");
        await viewer.waitFor({ state: "detached" });
        if (profile.name !== "tablet")
          await removePill(fixture, "첨부한 이미지 보기", "이미지 첨부 해제");
      }));

    test("a sent file shows in the message as its name and type, without actions", () =>
      withFixture(profile, "reasoning", async (fixture) => {
        const { page } = fixture;
        await attach(fixture, "파일 업로드", {
          name: "보낼 로그.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("log\n"),
        });
        const pill = page.getByRole("button", { name: "보낼 로그.txt", exact: true });
        await pill.getByText("TXT", { exact: true }).waitFor();
        await fixture.press(page.getByRole("button", { name: "메시지 보내기" }));
        await pill.waitFor({ state: "detached" });
        const sent = page.getByText("보낼 로그.txt", { exact: true });
        await sent.waitFor();
        await page.getByText("TXT", { exact: true }).waitFor();
        expect(await page.getByRole("button", { name: /보낼 로그\.txt/ }).count()).toBe(0);
      }));
  });
