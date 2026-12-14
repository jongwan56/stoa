import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

/** The answer the Pane sent to the fixture Host's pending permission `requestId`. */
async function response(fixture: Fixture, requestId: string) {
  const request = await fixture.request(
    (request) => request.type === "agent_permission_response" && request.requestId === requestId,
    `answer to ${requestId}`,
  );
  return request.response as Record<string, unknown>;
}

async function expectTrackOverlay(fixture: Fixture, options: { atEnd: boolean }) {
  const list = fixture.page.getByTestId("agent-chat-scroll");
  const track = await fixture.page.getByTestId("composer-track-scroll").boundingBox();
  if (!track) throw new Error("Composer track missing");
  const geometry = await list.evaluate((element, track) => {
    const viewport = element.getBoundingClientRect();
    const visible = Array.from(element.querySelectorAll("[data-history-row-id]"), (row) =>
      row.getBoundingClientRect(),
    ).filter((row) => row.bottom > viewport.top && row.top < viewport.bottom);
    const intersecting = visible.filter(
      (row) =>
        Math.min(row.bottom, viewport.bottom, track.y + track.height) >
          Math.max(row.top, viewport.top, track.y) &&
        row.right > track.x &&
        row.left < track.x + track.width,
    );
    return {
      viewportTop: viewport.top,
      viewportBottom: viewport.bottom,
      visible: visible.length,
      intersecting: intersecting.length,
    };
  }, track);
  expect(geometry.visible).toBeGreaterThan(0);
  expect(track.y).toBeGreaterThanOrEqual(geometry.viewportTop);
  expect(track.y + track.height).toBeLessThanOrEqual(geometry.viewportBottom + 1);
  if (options.atEnd) expect(geometry.intersecting).toBe(0);
}

for (const profile of selectedProfiles())
  describe(`${profile.name} prompts`, () => {
    test("several questions are answered one tab at a time and submitted together", () =>
      withFixture(profile, "questions", async (fixture) => {
        const { page } = fixture;
        const next = page.getByRole("button", { name: "다음" });
        await page.getByRole("tab", { name: "3개 중 1번째 질문" }).waitFor();
        expect(await next.isDisabled()).toBe(true);
        await fixture.press(page.getByRole("radio", { name: "파랑" }));
        await fixture.press(next);
        await fixture.press(page.getByRole("radio", { name: "크게" }));
        await fixture.press(next);
        await fixture.press(page.getByRole("checkbox", { name: "알림" }));
        await fixture.press(page.getByRole("checkbox", { name: "자동 저장" }));
        await fixture.press(page.getByRole("button", { name: "제출" }));
        const answer = await response(fixture, "question");
        expect(answer.behavior).toBe("allow");
        expect((answer.updatedInput as { answers: unknown }).answers).toEqual({
          색상: "파랑",
          크기: "크게",
          기능: "알림, 자동 저장",
        });
        await page.getByText("어떤 색상을 사용할까요?").waitFor({ state: "detached" });
      }));

    test("closing the questions declines them", () =>
      withFixture(profile, "questions", async (fixture) => {
        const { page } = fixture;
        await page.getByText("어떤 색상을 사용할까요?").waitFor();
        await fixture.press(page.getByRole("button", { name: "닫기" }));
        expect((await response(fixture, "question")).behavior).toBe("deny");
        await page.getByText("어떤 색상을 사용할까요?").waitFor({ state: "detached" });
      }));

    test("a question arriving during the turn shows its card", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        await page.getByRole("button", { name: "질문 2개" }).click();
        await page.getByRole("tab", { name: "2개 중 1번째 질문" }).waitFor();
        await page.getByRole("radio", { name: "초록" }).waitFor();
      }));

    for (const inside of [true, false]) {
      test(`the last approval ${inside ? "hands dock focus to the Composer" : "preserves focus outside the dock"}`, () =>
        withFixture(profile, "approvals", async (fixture) => {
          const { page } = fixture;
          const dock = page.getByRole("region", { name: "응답 대기", exact: true });
          const edit = dock.getByRole("region", { name: "src/config.ts 편집", exact: true });
          const mode = dock.getByRole("region", { name: "모드 전환 승인", exact: true });
          const focused = inside
            ? mode.getByRole("button", { name: "세부 정보", exact: true })
            : page.getByRole("combobox", { name: "Fixture 상태" });
          await focused.focus();
          // The Host can resolve a request without moving the reader's focus to its reply button.
          await edit
            .getByRole("button", { name: "수락", exact: true })
            .evaluate((element: HTMLButtonElement) => element.click());
          await edit.waitFor({ state: "hidden" });
          expect(await focused.evaluate((element) => document.activeElement === element)).toBe(
            true,
          );
          await mode
            .getByRole("button", { name: "허용", exact: true })
            .evaluate((element: HTMLButtonElement) => element.click());
          await dock.waitFor({ state: "hidden" });
          expect(
            await (inside ? fixture.composer() : focused).evaluate(
              (element) => document.activeElement === element,
            ),
          ).toBe(true);
        }));
    }

    test("a pending approval stays in view at the top of a long conversation", () =>
      withFixture(profile, "conversation", async (fixture) => {
        const { page } = fixture;
        const list = page.getByTestId("agent-chat-scroll");
        await eventually(async () => {
          expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(1);
        });
        await fixture.press(page.getByRole("button", { name: "승인 요청", exact: true }));
        const approval = page.getByRole("region", { name: "명령 실행 승인", exact: true });
        const dock = page.getByRole("region", { name: "응답 대기", exact: true });
        await fixture.settled(dock);
        const jump = page.getByRole("button", { name: "맨 아래로 스크롤" });
        await jump.waitFor({ state: "hidden" });
        await expectTrackOverlay(fixture, { atEnd: true });

        await list.focus();
        const first = page.getByText("요청 0: 동기화와 알림 상태를 확인해 주세요.", {
          exact: true,
        });
        await eventually(async () => {
          if (fixture.touch) {
            const box = await list.boundingBox();
            if (!box) throw new Error("Conversation scroller has no layout");
            await fixture.cdp.send("Input.synthesizeScrollGesture", {
              x: box.x + box.width / 2,
              y: box.y + box.height / 2,
              yDistance: 4000,
              gestureSourceType: "touch",
              speed: 8000,
            });
          } else {
            await page.keyboard.press("Home");
          }
          expect(await first.count()).toBe(1);
          expect(await list.evaluate((element) => element.scrollTop)).toBe(0);
        }, 45_000);
        await jump.waitFor();
        await expectTrackOverlay(fixture, { atEnd: false });
        const jumpBox = await jump.boundingBox();
        const trackBox = await page.getByTestId("composer-track-scroll").boundingBox();
        if (!jumpBox || !trackBox) throw new Error("Floating bottom controls missing");
        expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(trackBox.y);

        const bounds = await approval.evaluate((card) => {
          const transcript = document.querySelector('[data-testid="agent-chat-scroll"]');
          if (!transcript) throw new Error("Conversation scroller missing");
          const { top, bottom } = card.getBoundingClientRect();
          return {
            inside: transcript.contains(card),
            top,
            bottom,
            listEnd: transcript.getBoundingClientRect().bottom,
          };
        });
        expect(bounds.inside).toBe(false);
        expect(bounds.top).toBeGreaterThanOrEqual(bounds.listEnd);
        expect(bounds.bottom).toBeLessThanOrEqual(profile.height);
        expect(await list.evaluate((element) => element.scrollTop)).toBe(0);
        expect(await dock.getByRole("region", { name: "명령 실행 승인" }).count()).toBe(1);
        await fixture.press(dock.getByRole("button", { name: "거절", exact: true }));
        await dock.waitFor({ state: "hidden" });
        expect(await list.evaluate((element) => element.scrollTop)).toBe(0);
      }));

    for (const [button, behavior] of [
      ["허용", "allow"],
      ["거절", "deny"],
    ] as const)
      test(`${button} answers a command approval with ${behavior}`, () =>
        withFixture(profile, "approval", async (fixture) => {
          const { page } = fixture;
          const card = page.getByRole("region", { name: "명령 실행 승인" });
          await card.getByText("명령 실행 승인").waitFor();
          expect(await card.getByText("printf fixture", { exact: true }).count()).toBe(1);
          expect(await card.getByRole("button", { name: "세부 정보" }).count()).toBe(0);
          await fixture.press(card.getByRole("button", { name: button }));
          const answer = await response(fixture, "approval");
          expect(answer.behavior).toBe(behavior);
          expect(answer.selectedActionId).toBe(behavior === "allow" ? "accept" : "decline");
          await card.waitFor({ state: "hidden" });
        }));

    test("a request the conversation cannot answer offers only to decline it", () =>
      withFixture(profile, "unsupported", async (fixture) => {
        const { page } = fixture;
        const card = page.getByRole("region", {
          name: "지원하지 않는 요청: item/permissions/requestApproval",
        });
        await card.getByText("지원하지 않는 요청: item/permissions/requestApproval").waitFor();
        await card.getByText("의존성을 설치하려면 network 접근이 필요합니다").waitFor();
        expect(await card.getByText('"enabled": true').count()).toBe(0);
        expect(await card.getByRole("button").allTextContents()).toEqual(["세부 정보", "거절"]);
        await fixture.press(card.getByRole("button", { name: "세부 정보" }));
        await card.getByText('"enabled": true').waitFor();
        await fixture.press(card.getByRole("button", { name: "거절" }));
        const answer = await response(fixture, "unsupported-request");
        expect(answer.behavior).toBe("deny");
        expect(answer.selectedActionId).toBe("decline");
        await card.waitFor({ state: "detached" });
      }));

    for (const [button, behavior] of [
      ["구현", "allow"],
      ["거부", "deny"],
    ] as const)
      test(`${button} answers a proposed plan with ${behavior}`, () =>
        withFixture(profile, "plan", async (fixture) => {
          const { page } = fixture;
          const heading = page.getByRole("heading", { name: "재시도 설정 변경" });
          await heading.waitFor();
          await page.getByText("설정 테스트를 실행합니다.").waitFor();
          await fixture.press(page.getByRole("button", { name: button }));
          expect((await response(fixture, "plan")).behavior).toBe(behavior);
          await heading.waitFor({ state: "detached" });
        }));

    test("Antigravity questions show recommendation badge, multi-select hint, and structured responses", () =>
      withFixture(profile, "question-antigravity", async (fixture) => {
        const { page } = fixture;
        await page.getByRole("tab", { name: "2개 중 1번째 질문" }).waitFor();
        await page.getByText("추천").waitFor();
        await fixture.press(
          page.getByRole("radio", {
            name: "(Recommended) 화면 가리기(블랙아웃) 기능만 먼저 추가 (감마 0 + DDC 밝기 0, 재연결 시 유지)",
          }),
        );
        await fixture.press(page.getByRole("button", { name: "다음" }));
        await page.getByText("복수 선택 가능").waitFor();
        await fixture.press(
          page.getByRole("checkbox", {
            name: "(Recommended) 메뉴 막대 UI (전체·개별 모니터 토글 및 상태 표시)",
          }),
        );
        const other = page.getByRole("textbox", {
          name: "블랙아웃을 어떻게 켜고 끄길 원하시나요?",
        });
        await other.fill("원격 스크립트");
        await fixture.press(page.getByRole("button", { name: "제출" }));
        const answer = await response(fixture, "antigravity-question");
        expect(answer.behavior).toBe("allow");
        expect((answer.updatedInput as { responses: unknown }).responses).toEqual({
          q1: { selected: ["1"] },
          q2: { selected: ["1"], written: "원격 스크립트" },
        });
        await page
          .getByText("블랙아웃을 어떻게 켜고 끄길 원하시나요?")
          .waitFor({ state: "detached" });
      }));

    test("ACP question fallback shows a visible warning notice above the fallback text", () =>
      withFixture(profile, "acp-question-fallback", async (fixture) => {
        const { page } = fixture;
        await page.getByText(/Fallback 표시:/).waitFor();
        await page.getByText("Focus 모드에 넣을 기능 범위를 어떻게 잡을까요?").waitFor();
      }));
  });
