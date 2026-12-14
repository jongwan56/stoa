import { describe, expect, test } from "bun:test";
import { eventually, type Fixture, selectedProfiles, withFixture } from "./harness";

const clipboard = (fixture: Fixture) => fixture.page.evaluate(() => navigator.clipboard.readText());

/** The rows state's finished turn, folded into its summary row until it is opened. */
const SUMMARY = "셸 명령 1개 실행, 검색 1회 수행, 그리고 다른 도구 4개 호출 · 실패 1";
const FAILED_COMMAND = "Shell bun run lint 실패";

/** The localized clock can follow a date when the fixture opens around midnight. */
const SENT_AT = /(?:오전|오후) \d{1,2}:\d{2}/;
const FINISHED = new RegExp(`^\\d+s 소요, .*${SENT_AT.source}에 끝남$`);

async function openRowsTurn(fixture: Fixture) {
  await fixture.press(fixture.page.getByRole("button", { name: SUMMARY }));
  await fixture.page.getByRole("button", { name: FAILED_COMMAND }).waitFor();
}

/** Opens a tool call's details as this profile does: in place, or in a sheet on the phone. */
async function openCall(fixture: Fixture, name: string) {
  await fixture.press(fixture.page.getByRole("button", { name }));
  if (fixture.profile.name === "phone") await fixture.page.getByRole("dialog").waitFor();
}

/** Closes what `openCall` opened: the sheet, or the details in place. */
async function closeCall(fixture: Fixture, name: string) {
  const { page } = fixture;
  if (fixture.profile.name === "phone") {
    await fixture.pressSettled(page.getByRole("dialog").getByRole("button", { name: "닫기" }));
    await page.getByRole("dialog").waitFor({ state: "detached" });
  } else await fixture.press(page.getByRole("button", { name }));
}

/** A finished turn's footer, named by its duration and when it ended. */
const footer = (fixture: Fixture) =>
  fixture.page.getByRole("button", { name: /^\d+s 소요, .+에 끝남$/ });

for (const profile of selectedProfiles())
  describe(`${profile.name} conversation rows`, () => {
    test("ACP names its work and shows the turn error after the agent's last message", () =>
      withFixture(profile, "acp-feedback", async (fixture) => {
        const { page } = fixture;
        const failure = page.getByText("Antigravity가 연결 오류를 보고했습니다.", { exact: true });
        const progress = page.getByText("파일을 확인하고 빌드를 시작했습니다.", { exact: true });
        await progress.waitFor();
        await page
          .getByRole("button", { name: /파일 1개 변경.*셸 명령 1개 실행.*파일 1개 읽음/ })
          .waitFor();
        await fixture.press(page.getByRole("button", { name: "ACP 턴 실패" }));
        await failure.waitFor();
        const transcript = await page.locator("body").innerText();
        expect(transcript.indexOf(await progress.innerText())).toBeLessThan(
          transcript.indexOf(await failure.innerText()),
        );
        await fixture.press(page.getByRole("button", { name: "패널 다시 마운트" }));
        await failure.waitFor();
        expect(await failure.count()).toBe(1);
      }));

    test("ACP explains a token limit in the Pane's language", () =>
      withFixture(profile, "acp-feedback", async (fixture) => {
        const { page } = fixture;
        await page.getByText("파일을 확인하고 빌드를 시작했습니다.", { exact: true }).waitFor();
        await fixture.press(page.getByRole("button", { name: "ACP 토큰 한도" }));
        await page
          .getByText("에이전트가 토큰 한도에 도달해 중단했습니다.", { exact: true })
          .waitFor();
      }));

    test("ACP keeps the finished turn's answer visible when a follow-up reply arrives later", () =>
      withFixture(profile, "acp-feedback", async (fixture) => {
        const { page } = fixture;
        const primary = page.getByText("파일을 확인하고 빌드를 시작했습니다.", { exact: true });
        const followUp = page.getByText("백그라운드 작업이 끝나고 이어서 알립니다.", {
          exact: true,
        });
        await primary.waitFor();
        await fixture.press(page.getByRole("button", { name: "작업 완료" }));
        await page
          .getByRole("button", { name: /파일 1개 변경.*셸 명령 1개 실행.*파일 1개 읽음/ })
          .waitFor();
        await fixture.press(page.getByRole("button", { name: "ACP 후속 답변" }));
        await followUp.waitFor();
        await primary.waitFor();
        const transcript = await page.locator("body").innerText();
        expect(transcript.indexOf(await primary.innerText())).toBeLessThan(
          transcript.indexOf(await followUp.innerText()),
        );
        await fixture.press(page.getByRole("button", { name: "패널 다시 마운트" }));
        await primary.waitFor();
        await followUp.waitFor();
      }));

    test("a finished turn's rows show their words once its summary opens", () =>
      withFixture(profile, "rows", async (fixture) => {
        const { page } = fixture;
        // A compaction stays in view while its turn is folded.
        await page.getByText("자동 컨텍스트 압축 완료").waitFor();
        expect(await page.getByText("알림 대기열이 거의 찼습니다.").count()).toBe(0);
        await openRowsTurn(fixture);
        await page.getByText("말함", { exact: true }).waitFor();
        await page.getByText("알림 경로 점검을 시작합니다.").waitFor();
        for (const name of [
          "Search deliver(",
          "Fetch https://example.com/notify",
          "mcp__tracker__get_issue",
          "작업 2개를 새로 추가함",
        ])
          await page.getByRole("button", { name }).waitFor();
        // A call with nothing to show names its tool without offering to open.
        await page.getByText("Glob", { exact: true }).waitFor();
        expect(await page.getByRole("button", { name: "Glob" }).count()).toBe(0);
        for (const notice of [
          "Host가 알림 설정을 다시 읽었습니다.",
          "알림 대기열이 거의 찼습니다.",
          "알림 서버에 연결하지 못했습니다.",
        ])
          await page.getByText(notice, { exact: true }).waitFor();
        await page.getByText("알림 경로를 점검했습니다. 린트 오류 하나를 고쳐야 합니다.").waitFor();
      }));

    // Stoa patch 0041: a local command Claude Code recorded and what it printed, rendered as the
    // terminal renders them.
    test("a local command's output is drawn under it in Markdown", () =>
      withFixture(profile, "local-command", async (fixture) => {
        const { page } = fixture;
        await page.getByText("/model claude-haiku-5-5", { exact: true }).waitFor();
        await page.getByText("haiku (claude-haiku-5-5)", { exact: true }).waitFor();
        await page.getByRole("heading", { name: "Context Usage" }).waitFor();
        await page.getByText("Model:", { exact: true }).waitFor();
        await page.getByText("foo", { exact: true }).waitFor();
        // The Markdown is rendered, not shown as typed.
        expect(await page.getByText(/`|\*\*|##/).count()).toBe(0);
      }));

    test("a failed command shows its command, output and error", () =>
      withFixture(profile, "rows", async (fixture) => {
        const { page } = fixture;
        await openRowsTurn(fixture);
        const error = page.getByText("Command failed with exit code 1", { exact: true });
        expect(await error.count()).toBe(0);
        await openCall(fixture, FAILED_COMMAND);
        await page.getByText(/^\$ bun run lint/).waitFor();
        await page.getByText(/src\/notify\.ts:12 사용하지 않는 변수/).waitFor();
        await page.getByText("오류", { exact: true }).waitFor();
        await error.waitFor();
        await closeCall(fixture, FAILED_COMMAND);
        await error.waitFor({ state: "detached" });
      }));

    test("a search, a fetch and an MCP call show what they found, read and sent", () =>
      withFixture(profile, "rows", async (fixture) => {
        const { page } = fixture;
        await openRowsTurn(fixture);
        const shows: [string, (string | RegExp)[]][] = [
          ["Search deliver(", [/src\/notify\.ts\s+src\/queue\.ts/]],
          ["Fetch https://example.com/notify", [/https:\/\/example\.com\/notify\s+알림은 한 번만/]],
          ["mcp__tracker__get_issue", ["입력", "출력", /"id": "STR-12"/, /"title": "알림 중복"/]],
        ];
        for (const [name, texts] of shows) {
          await openCall(fixture, name);
          for (const text of texts)
            await page.getByText(text, typeof text === "string" ? { exact: true } : {}).waitFor();
          await closeCall(fixture, name);
        }
      }));

    test("the agent's task list opens to its tasks and folds again", () =>
      withFixture(profile, "rows", async (fixture) => {
        const { page } = fixture;
        await openRowsTurn(fixture);
        const task = page.getByText("중복 원인 정리", { exact: true });
        expect(await task.count()).toBe(0);
        await fixture.press(page.getByRole("button", { name: "작업 2개를 새로 추가함" }));
        await page.getByText("알림 경로 확인", { exact: true }).waitFor();
        await task.waitFor();
        await fixture.press(page.getByRole("button", { name: "작업 2개를 새로 추가함" }));
        await task.waitFor({ state: "detached" });
      }));

    test("an answer longer than the conversation draws ends with a notice of its size", () =>
      withFixture(profile, "long-answer", async ({ page }) => {
        await page.getByText(/^메시지는 \d+바이트까지만 표시됩니다\.$/).waitFor();
        await page.getByText(/알림 기록 1을 확인했고/).waitFor();
        expect(await page.getByText(/알림 기록 1200을 확인했고/).count()).toBe(0);
      }));

    test("a finished turn's footer names how long it worked and copies the answer", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        // The footer shows the duration; its name adds when the turn ended, which a touch screen,
        // where nothing points at the duration, shows as well.
        if (fixture.touch)
          expect(await footer(fixture).innerText()).toMatch(/^\d+s 소요, .+에 끝남$/);
        else expect(await footer(fixture).ariaSnapshot()).toMatch(/: \d+s 소요$/);
        await page.getByRole("button", { name: "이 대화에서 분기" }).waitFor();
        await fixture.press(page.getByRole("button", { name: "턴 복사" }));
        await page.getByRole("button", { name: "복사됨" }).waitFor();
        await eventually(async () =>
          expect(await clipboard(fixture)).toContain(
            "테스트를 통과했고 `src/config.ts`의 재시도 횟수를 5로 올렸습니다.",
          ),
        );
      }));

    if (!profile.touch)
      test("pointing at a finished turn's duration shows when it ended instead", () =>
        withFixture(profile, "tools", async (fixture) => {
          const label = footer(fixture);
          // What the footer shows follows its name's colon; the name itself holds both.
          const shows = async () => (await label.ariaSnapshot()).split('": ').at(-1) ?? "";
          expect(await shows()).toMatch(/^\d+s 소요$/);
          await label.hover();
          await eventually(async () => expect(await shows()).toMatch(SENT_AT));
          await fixture.page.mouse.move(0, 0);
          await eventually(async () => expect(await shows()).toMatch(/^\d+s 소요$/));
        }));

    if (profile.touch)
      test("a touch screen shows when a finished turn ended beside how long it worked", () =>
        withFixture(profile, "tools", async (fixture) => {
          const label = footer(fixture);
          const shows = await label.innerText();
          expect(shows).toMatch(FINISHED);
          // A tap does not trade one for the other.
          await fixture.press(label);
          expect(await label.innerText()).toBe(shows);
        }));

    test("a reloaded ACP turn without timestamps omits the duration and message timestamp", () =>
      withFixture(profile, "acp-reloaded", async (fixture) => {
        const { page } = fixture;
        await page.getByText("원래 시각이 없는 복원된 답변입니다.", { exact: true }).waitFor();
        await page.getByRole("button", { name: "턴 복사" }).waitFor();
        expect(await page.getByText(/소요/).count()).toBe(0);
        const prompt = page.getByText("다시 연 Antigravity 대화입니다.", { exact: true });
        if (!fixture.touch) await prompt.hover();
        await page.getByRole("button", { name: "메시지 복사" }).waitFor();
        expect(await page.getByText(SENT_AT).count()).toBe(0);
      }));

    test("a running turn's footer offers a fork while its command runs", () =>
      withFixture(profile, "running", async ({ page }) => {
        await page.getByRole("button", { name: /^Shell bun run test/ }).waitFor();
        // A freshly opened running fixture has already worked for seconds, not hours.
        const elapsed = await page.getByTestId("turn-working-elapsed").innerText();
        expect(elapsed).toMatch(/^(?:[1-9]\d?s|[1-5]m(?: [1-9]\d?s)?)$/);
        await page.getByRole("button", { name: "이 대화에서 분기" }).waitFor();
        expect(await page.getByRole("button", { name: "턴 복사" }).count()).toBe(0);
      }));

    test("a running call is named once while its labels shine", () =>
      withFixture(profile, "running", async ({ page }) => {
        const call = page.getByRole("button", { name: "Shell bun run test", exact: true });
        await call.waitFor();
        expect(await call.ariaSnapshot()).toBe('- button "Shell bun run test"');
      }));

    test("a sent message shows when it was sent beside its actions", () =>
      withFixture(profile, "tools", async (fixture) => {
        const { page } = fixture;
        const message = page.getByText("테스트를 돌리고 재시도 횟수를 5로 올려 주세요.");
        await message.waitFor();
        if (!fixture.touch) await message.hover();
        await page.getByRole("article").filter({ has: message }).getByText(SENT_AT).waitFor();
        await page.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }).waitFor();
      }));

    test("a message from another agent names its sender", () =>
      withFixture(profile, "messages", async ({ page }) => {
        await page.getByText("리뷰를 마쳤습니다. 재시도 횟수만 확인해 주세요.").waitFor();
        const sender = page.getByRole("button", { name: "리뷰 에이전트이(가) 보냄" });
        await sender.waitFor();
        expect(await sender.isEnabled()).toBe(true);
      }));

    test("a message a Claude subagent or session sends in names it and is not the user's", () =>
      withFixture(profile, "handback", async (fixture) => {
        const { page } = fixture;
        for (const [name, text] of [
          ["general-purpose", "테스트 12개가 모두 통과했습니다."],
          ["docs-session", "릴리스 노트를 검토해 주세요."],
        ] as const) {
          const message = page.getByRole("article").filter({ hasText: text });
          await message.waitFor();
          await message.getByText(`${name}이(가) 보냄`, { exact: true }).waitFor();
          if (!fixture.touch) await message.getByText(text).hover();
          await message.getByRole("button", { name: "메시지 복사" }).waitFor();
          // Another agent's words are nothing of the user's to rewind to.
          expect(
            await message.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }).count(),
          ).toBe(0);
        }
        // The user's own prompt keeps its rewind.
        const own = page.getByRole("article").filter({ hasText: "서브에이전트로" });
        if (!fixture.touch) await own.getByText("서브에이전트로 테스트를 돌려 주세요.").hover();
        await own.getByRole("button", { name: "이 메시지 시점으로 되돌리기" }).waitFor();
      }));

    test("a long sent message folds behind 더 보기 and opens to its end", () =>
      withFixture(profile, "messages", async (fixture) => {
        const { page } = fixture;
        const last = page.getByText(/16\. 동기화 기록 16을 다시 확인해 주세요\./);
        await page.getByRole("button", { name: "더 보기" }).waitFor();
        await last.waitFor();
        // The folded part is cut off where the message ends.
        const lastLineShows = () =>
          last.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const lines = [...range.getClientRects()];
            const bottom = lines.at(-1)?.bottom ?? 0;
            let clip: Element | null = element.parentElement;
            while (clip && getComputedStyle(clip).overflowY === "visible")
              clip = clip.parentElement;
            return !clip || bottom <= clip.getBoundingClientRect().bottom + 1;
          });
        expect(await lastLineShows()).toBe(false);
        await fixture.press(page.getByRole("button", { name: "더 보기" }));
        await page.getByRole("button", { name: "접기" }).waitFor();
        await eventually(async () => expect(await lastLineShows()).toBe(true));
        await fixture.press(page.getByRole("button", { name: "접기" }));
        await page.getByRole("button", { name: "더 보기" }).waitFor();
        await eventually(async () => expect(await lastLineShows()).toBe(false));
      }));

    if (!profile.touch)
      test("pointing at a call that reads a file offers to open the file", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: /파일 \d+개 변경/ }));
          const read = page.getByRole("button", { name: /^Read src\/config\.ts/ });
          await read.hover();
          await fixture.press(page.getByRole("button", { name: "파일 열기", exact: true }));
          await eventually(async () =>
            expect((await fixture.navigations()).map((navigation) => navigation.target)).toEqual([
              { kind: "file", path: "src/config.ts" },
            ]),
          );
        }));

    if (profile.touch)
      test("a touch screen offers 파일 열기 on every call on a file without pointing", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: /파일 \d+개 변경/ }));
          await page.getByRole("button", { name: /^Read src\/config\.ts/ }).waitFor();
          const open = page.getByRole("button", { name: "파일 열기", exact: true });
          // The read, the edit and the write each offer it; the command does not.
          await eventually(async () => expect(await open.count()).toBe(3));
          expect(await fixture.hittable(open.first())).toBe(true);
          await fixture.press(open.first());
          await eventually(async () =>
            expect((await fixture.navigations()).map((navigation) => navigation.target)).toEqual([
              { kind: "file", path: "src/config.ts" },
            ]),
          );
        }));

    if (!profile.touch)
      test("an opened write's 파일 열기 sits beside its row, not inside the row's button", () =>
        withFixture(profile, "tools", async (fixture) => {
          const { page } = fixture;
          await fixture.press(page.getByRole("button", { name: /파일 \d+개 변경/ }));
          const write = page.getByRole("button", { name: /^Write docs\/retries\.md/ });
          await fixture.press(write);
          await page.getByText("요청은 최대 5번 다시 시도합니다.").waitFor();
          await write.hover();
          const open = page.getByRole("button", { name: "파일 열기", exact: true });
          await open.waitFor();
          // The row is named by its call alone, and the action is no button's content.
          await page.getByRole("button", { name: "Write docs/retries.md", exact: true }).waitFor();
          expect(await open.evaluate((element) => element.parentElement?.closest("button"))).toBe(
            null,
          );
          await fixture.press(open);
          await eventually(async () =>
            expect((await fixture.navigations()).map((navigation) => navigation.target)).toEqual([
              { kind: "file", path: "docs/retries.md" },
            ]),
          );
        }));

    test("what the agent reported that the conversation cannot draw shows by its kind", () =>
      withFixture(profile, "unsupported", async (fixture) => {
        const { page } = fixture;
        const notice = page.getByRole("button", {
          name: "지원하지 않는 항목: system/notification",
        });
        // A newer Host's item of a type this App does not know is one too.
        await page.getByRole("button", { name: "지원하지 않는 항목: map_card" }).waitFor();
        expect(await page.getByText("MCP server docs failed to connect").count()).toBe(0);
        await fixture.press(notice);
        expect(await notice.getAttribute("aria-expanded")).toBe("true");
        await page.getByText('"text": "MCP server docs failed to connect"').waitFor();
        await fixture.press(notice);
        await page.getByText("MCP server docs failed to connect").waitFor({ state: "detached" });
      }));

    test("a request the turn waits to retry shows by the working mark, counting down", () =>
      withFixture(profile, "retry", async (fixture) => {
        const { page } = fixture;
        const working = page.getByRole("status", { name: "에이전트 실행 중" });
        const status = working.getByText(/^API 오류 \(529\) · /);
        await status.waitFor();
        expect(await status.textContent()).toMatch(
          /^API 오류 \(529\) · \d+s 후 다시 시도 · 시도 3\/10$/,
        );
        const first = await status.textContent();
        await eventually(async () => expect(await status.textContent()).not.toBe(first));
        // It stays on the footer's one line, inside the Pane.
        const box = await status.boundingBox();
        const indicator = await working.boundingBox();
        if (!box || !indicator) throw new Error("The working mark is not laid out.");
        expect(box.y).toBeGreaterThanOrEqual(indicator.y);
        expect(box.y + box.height).toBeLessThanOrEqual(indicator.y + indicator.height);
        expect(box.x + box.width).toBeLessThanOrEqual(profile.width);
      }));

    test("what the turn waits on in the agent's words shows by the working mark", () =>
      withFixture(profile, "reconnect", async (fixture) => {
        const working = fixture.page.getByRole("status", { name: "에이전트 실행 중" });
        const status = working.getByText(
          "Reconnecting... 2/5 · Stream disconnected before completion: error sending request for url",
        );
        await status.waitFor();
        expect(await status.textContent()).toBe(
          "Reconnecting... 2/5 · Stream disconnected before completion: error sending request for url",
        );
        const box = await status.boundingBox();
        const indicator = await working.boundingBox();
        if (!box || !indicator) throw new Error("The working mark is not laid out.");
        expect(box.y + box.height).toBeLessThanOrEqual(indicator.y + indicator.height);
        expect(box.x + box.width).toBeLessThanOrEqual(profile.width);
      }));

    test("the usage limit the agent warns about shows in the Pane's toast", () =>
      withFixture(profile, "usage-warning", async (fixture) => {
        const toast = fixture.page.getByRole("status").filter({ hasText: "주간 한도의 94%" });
        await toast.waitFor();
        expect(await toast.textContent()).toMatch(/^주간 한도의 94%를 사용했습니다 · .+에 초기화$/);
        const box = await toast.boundingBox();
        if (!box) throw new Error("The toast is not laid out.");
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(profile.width);
      }));

    test("a running subagent's mark reads as running", () =>
      withFixture(profile, "tracks", async (fixture) => {
        await fixture.press(fixture.page.getByRole("button", { name: "1개 실행 중" }));
        await fixture.page
          .getByRole("menuitem", { name: "테스트 실패 원인 조사" })
          .getByRole("progressbar", { name: "에이전트 실행 중" })
          .waitFor();
      }));
  });
