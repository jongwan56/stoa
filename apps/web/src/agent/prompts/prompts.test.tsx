// @vitest-environment jsdom

import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { setExternalUrlOpener } from "@stoa/agent-core/external-link";
import type { PendingPermission } from "@stoa/agent-core/pane-model";
import type { AgentPermissionRequest } from "@stoa/agent-protocol/agent-types";
import { AgentPermissionRequestPayloadSchema } from "@stoa/agent-protocol/pane-wire";
import { fireEvent, screen } from "@testing-library/dom";
import { describe, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { PendingPromptDock } from "./pending-prompt-dock";
import { PlanCard, type PlanState } from "./plan-card";
import type { PromptLinks } from "./prompt-markdown";

// A prompt reaches the agent as the user answered it, as the agent's CLI would pass it on: the
// question's answers by header, the action chosen, once.

/** Lets a closing fold finish, as it waits a few frames for its animation. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const links: PromptLinks = {
  scope: () => ({}),
};

/** A Host that takes each answer, or keeps the one `hold` returns waiting. */
function host(answer: () => Promise<unknown> = async () => ({})) {
  const respond = vi.fn(answer);
  return {
    respond,
    client: { respondToPermissionAndWait: respond } as unknown as StoaDaemonClient,
  };
}

function show(
  requests: AgentPermissionRequest[],
  options: { cwd?: string; answer?: () => Promise<unknown> } = {},
) {
  const { respond, client } = host(options.answer);
  const permissions: PendingPermission[] = requests.map((request) => ({
    key: `pane:${request.id}`,
    agentId: "pane",
    request,
  }));
  const view = mountView(PendingPromptDock, {
    permissions,
    client,
    cwd: options.cwd,
    links,
    compact: false,
  });
  return { ...view, respond };
}

const press = (name: string) => screen.getByRole("button", { name }).click();
const checked = (role: string, name: string) =>
  screen.getByRole(role, { name }).getAttribute(role === "tab" ? "aria-selected" : "aria-checked");
const sentAnswers = (respond: ReturnType<typeof host>["respond"]) =>
  (respond.mock.calls[0] as unknown[] | undefined)?.[2];

function question(id: string, questions: unknown[], input: Record<string, unknown> = {}) {
  return {
    id,
    provider: "claude",
    name: "AskUserQuestion",
    kind: "question",
    input: { ...input, questions },
  } satisfies AgentPermissionRequest;
}

const COLOR = {
  question: "Which color?",
  header: "Color",
  options: [{ label: "Blue", description: "The default" }, { label: "Green" }],
};
const FEATURES = {
  question: "Which features?",
  header: "Features",
  multiSelect: true,
  options: [{ label: "Alerts" }, { label: "Autosave" }, { label: "Sync" }],
};
const BRANCH = { question: "Name the branch.", header: "Name", options: [] };
const SCOPE = {
  question: "How far?",
  header: "Scope",
  allowOther: true,
  options: [{ label: "Settings" }, { label: "Settings and docs" }],
};

describe("a question card", () => {
  test("moves through its questions by tab and submits every answer together", async () => {
    const { respond } = show([question("q", [COLOR, FEATURES], { origin: "cli" })]);
    expect(checked("tab", "2개 중 1번째 질문")).toBe("true");
    const next = screen.getByRole("button", { name: "다음" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    screen.getByRole("radio", { name: "Blue" }).click();
    expect(next.disabled).toBe(false);
    next.click();
    expect(checked("tab", "2개 중 2번째 질문")).toBe("true");
    expect(
      screen.getByRole("tab", { name: "2개 중 1번째 질문" }).querySelector(".lucide-check"),
    ).not.toBeNull();
    screen.getByRole("checkbox", { name: "Sync" }).click();
    screen.getByRole("checkbox", { name: "Alerts" }).click();
    press("제출");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "q",
      {
        behavior: "allow",
        updatedInput: {
          origin: "cli",
          questions: [COLOR, FEATURES],
          answers: { Color: "Blue", Features: "Sync, Alerts" },
        },
      },
      15_000,
    );
  });

  test("a radio choice is picked and unpicked; a checkbox toggles alone", () => {
    show([question("q", [COLOR, FEATURES])]);
    const blue = screen.getByRole("radio", { name: "Blue" });
    expect(screen.getByRole("radiogroup", { name: "Which color?" }).textContent).toContain(
      "The default",
    );
    blue.click();
    screen.getByRole("radio", { name: "Green" }).click();
    expect([checked("radio", "Blue"), checked("radio", "Green")]).toEqual(["false", "true"]);
    screen.getByRole("radio", { name: "Green" }).click();
    expect(checked("radio", "Green")).toBe("false");
    screen.getByRole("tab", { name: "2개 중 2번째 질문" }).click();
    screen.getByRole("checkbox", { name: "Alerts" }).click();
    screen.getByRole("checkbox", { name: "Sync" }).click();
    screen.getByRole("checkbox", { name: "Alerts" }).click();
    expect([checked("checkbox", "Alerts"), checked("checkbox", "Sync")]).toEqual(["false", "true"]);
  });

  test("a second click of a double click and a link inside a choice leave it", () => {
    const opened = vi.fn();
    setExternalUrlOpener(opened);
    show([question("q", [{ ...COLOR, options: [{ label: "[Blue](https://example.com)" }] }])]);
    const blue = screen.getByRole("radio", { name: "[Blue](https://example.com)" });
    fireEvent.click(blue, { detail: 2 });
    expect(checked("radio", "[Blue](https://example.com)")).toBe("false");
    blue
      .querySelector("a")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(checked("radio", "[Blue](https://example.com)")).toBe("false");
    expect(opened).toHaveBeenCalledOnce();
  });

  test("Enter and a released Space pick a focused choice", () => {
    show([question("q", [COLOR])]);
    const blue = screen.getByRole("radio", { name: "Blue" });
    fireEvent.keyDown(blue, { key: "Enter" });
    expect(checked("radio", "Blue")).toBe("true");
    fireEvent.keyDown(blue, { key: " " });
    expect(checked("radio", "Blue")).toBe("true");
    fireEvent.keyUp(blue, { key: " " });
    expect(checked("radio", "Blue")).toBe("false");
  });

  test("words typed and a choice replace each other, and Enter moves on and submits", () => {
    const { respond, props } = show([question("q", [BRANCH, SCOPE])]);
    const name = screen.getByRole("textbox", { name: "Name the branch." }) as HTMLInputElement;
    expect(name.placeholder).toBe("답변을 입력하세요...");
    fireEvent.input(name, { target: { value: "fix/retries" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(checked("tab", "2개 중 2번째 질문")).toBe("true");
    const other = screen.getByRole("textbox", { name: "How far?" }) as HTMLInputElement;
    expect(other.placeholder).toBe("기타...");
    screen.getByRole("radio", { name: "Settings" }).click();
    other.focus();
    fireEvent.input(other, { target: { value: "Docs only" } });
    props.update((current) => ({ ...current, permissions: [...current.permissions] }));
    expect(document.activeElement).toBe(other);
    expect(checked("radio", "Settings")).toBe("false");
    screen.getByRole("radio", { name: "Settings and docs" }).click();
    expect(other.value).toBe("");
    fireEvent.input(other, { target: { value: "Docs only" } });
    fireEvent.keyDown(other, { key: "Enter" });
    fireEvent.keyDown(other, { key: "Enter" });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(sentAnswers(respond)).toMatchObject({
      updatedInput: { answers: { Name: "fix/retries", Scope: "Docs only" } },
    });
  });

  test("an IME composition and Shift+Enter keep the words in the field", () => {
    const { respond } = show([question("q", [BRANCH, SCOPE])]);
    const name = screen.getByRole("textbox", { name: "Name the branch." }) as HTMLInputElement;
    const outside = vi.fn();
    document.body.addEventListener("keydown", outside);
    fireEvent.compositionStart(name);
    fireEvent.input(name, { target: { value: "브랜" } });
    fireEvent.keyDown(name, { key: "Enter", isComposing: true });
    fireEvent.keyDown(name, { key: "Enter", keyCode: 229 });
    expect(checked("tab", "2개 중 1번째 질문")).toBe("true");
    // Until the composition ends the question has no words, so it cannot move on.
    expect((screen.getByRole("button", { name: "다음" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(name, { target: { value: "브랜치" } });
    fireEvent.compositionEnd(name);
    fireEvent.keyDown(name, { key: "Enter", shiftKey: true });
    expect(checked("tab", "2개 중 1번째 질문")).toBe("true");
    expect(outside).not.toHaveBeenCalled();
    fireEvent.keyDown(name, { key: "Enter" });
    screen.getByRole("tab", { name: "2개 중 1번째 질문" }).click();
    expect(
      (screen.getByRole("textbox", { name: "Name the branch." }) as HTMLInputElement).value,
    ).toBe("브랜치");
    expect(respond).not.toHaveBeenCalled();
    document.body.removeEventListener("keydown", outside);
  });

  test("dismissing declines, or answers blank when every question may stay blank", () => {
    const declined = show([question("q", [COLOR])]);
    press("닫기");
    expect(declined.respond).toHaveBeenCalledWith(
      "pane",
      "q",
      { behavior: "deny", message: "Dismissed by user" },
      15_000,
    );
    declined.unmount();
    const memo = {
      ...BRANCH,
      header: "Memo",
      allowEmpty: true,
      dismissLabel: "Skip",
      placeholder: "Notes",
    };
    const skipped = show([question("m", [memo])]);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLInputElement).placeholder).toBe("Notes");
    expect((screen.getByRole("button", { name: "제출" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    press("Skip");
    expect(sentAnswers(skipped.respond)).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { Memo: "" } },
    });
  });

  test("while the answer is on its way the pressed button spins; a refusal says so", async () => {
    let refuse!: (error: Error) => void;
    const { respond } = show([question("q", [COLOR])], {
      answer: () => new Promise((_, reject) => (refuse = reject)),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    screen.getByRole("radio", { name: "Blue" }).click();
    press("제출");
    const submit = screen.getByRole("button", { name: "제출" }) as HTMLButtonElement;
    expect(submit.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(submit.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "닫기" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("radio", { name: "Blue" }).getAttribute("aria-disabled")).toBe("true");
    press("닫기");
    expect(respond).toHaveBeenCalledTimes(1);
    refuse(new Error("timeout"));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(
      "응답을 보내지 못했습니다. 다시 선택해 주세요.",
    );
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("제출");
    expect(checked("radio", "Blue")).toBe("true");
  });

  test("a request whose questions cannot be read shows nothing", () => {
    const { container } = show([question("q", [])]);
    expect(container.textContent).toBe("");
  });

  test("renders Antigravity-style numbered choices, Recommended badge, multi-select hint, and structured responses", () => {
    const scope = {
      id: "q1",
      header: "1",
      question: "Focus 모드에 넣을 기능 범위를 어떻게 잡을까요?",
      allowOther: true,
      options: [
        { label: "(Recommended) 화면 가리기, 감마 0", value: "1" },
        { label: "자리 비움 모드", value: "2" },
      ],
    };
    const triggers = {
      id: "q2",
      header: "2",
      question: "블랙아웃을 어떻게 켜고 끄길 원하시나요?",
      multiSelect: true,
      allowOther: true,
      options: [
        { label: "(Recommended) 메뉴 막대 UI", value: "1" },
        { label: "CLI 제어", value: "2" },
      ],
    };
    const { respond } = show([
      {
        id: "agy-q",
        provider: "antigravity",
        name: "ask_question",
        kind: "question",
        input: { structured: true, questions: [scope, triggers] },
      },
    ]);
    expect(screen.queryByTestId("question-form-multi-select-hint")).toBeNull();
    expect(
      screen.getAllByTestId("question-form-option-number").map((el) => el.textContent),
    ).toEqual(["1.", "2."]);
    expect(screen.getByTestId("question-form-recommended-badge").textContent).toBe("추천");
    const recommendedChoice = screen.getByRole("radio", {
      name: "(Recommended) 화면 가리기, 감마 0",
    });
    expect(recommendedChoice.textContent).toContain("화면 가리기, 감마 0");
    expect(recommendedChoice.textContent).not.toContain("(Recommended)");
    recommendedChoice.click();
    press("다음");
    expect(screen.getByTestId("question-form-multi-select-hint").textContent).toBe(
      "복수 선택 가능",
    );
    screen.getByRole("checkbox", { name: "(Recommended) 메뉴 막대 UI" }).click();
    const other = screen.getByRole("textbox", {
      name: "블랙아웃을 어떻게 켜고 끄길 원하시나요?",
    }) as HTMLInputElement;
    fireEvent.input(other, { target: { value: "단축키 추가" } });
    press("제출");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "agy-q",
      {
        behavior: "allow",
        updatedInput: {
          structured: true,
          questions: [scope, triggers],
          answers: {
            "1": "(Recommended) 화면 가리기, 감마 0",
            "2": "(Recommended) 메뉴 막대 UI, 단축키 추가",
          },
          responses: {
            q1: { selected: ["1"] },
            q2: { selected: ["1"], written: "단축키 추가" },
          },
        },
      },
      15_000,
    );
  });
});

/** What the Host sends for `agy acp`'s approval to write a new file in the Pane's directory. */
const NEW_FILE = AgentPermissionRequestPayloadSchema.parse({
  id: "write",
  provider: "antigravity",
  name: "edit",
  kind: "tool",
  title: "File notes.md",
  detail: {
    type: "edit",
    filePath: "/tmp/project/notes.md",
    oldString: "",
    newString: "# Notes\n\nhello from agy",
  },
  actions: [
    { id: "allow", label: "Allow", behavior: "allow" },
    { id: "deny", label: "Deny", behavior: "deny" },
  ],
});

describe("an approval", () => {
  test("names its file from the Pane's directory, shows the change and sends the action", () => {
    const { container, respond } = show([NEW_FILE], { cwd: "/tmp/project" });
    expect(screen.getByText("File notes.md")).toBeTruthy();
    expect(screen.getByTestId("permission-request-file").textContent).toBe("notes.md");
    expect(container.textContent).toContain("+# Notes++hello from agy");
    expect(screen.queryByText("에이전트가 어떻게 진행할지 선택하세요.")).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Allow",
      "Deny",
    ]);
    press("Allow");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "write",
      { behavior: "allow", selectedActionId: "allow" },
      15_000,
    );
  });

  test("names a file outside the Pane's directory by its whole path", () => {
    show(
      [{ ...NEW_FILE, detail: { type: "write", filePath: "/private/var/notes.md", content: "x" } }],
      { cwd: "/tmp/project" },
    );
    expect(screen.getByTestId("permission-request-file").textContent).toBe("/private/var/notes.md");
  });

  test("names no file for a command, and declines for a Host that offers no choices", () => {
    const { container, respond } = show([
      {
        id: "rm",
        provider: "claude",
        name: "Bash",
        kind: "tool",
        input: { command: "rm doomed.txt" },
        detail: { type: "shell", command: "rm doomed.txt" },
      },
    ]);
    expect(screen.queryByTestId("permission-request-file")).toBeNull();
    expect(screen.getByText("Bash")).toBeTruthy();
    expect(container.textContent).toContain("rm doomed.txt");
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "수락",
      "거부",
    ]);
    expect(
      screen.getByRole("button", { name: "수락" }).querySelector(".lucide-check"),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: "거부" }).querySelector(".lucide-x")).not.toBeNull();
    press("거부");
    expect(respond).toHaveBeenCalledWith(
      "pane",
      "rm",
      { behavior: "deny", selectedActionId: "reject" },
      15_000,
    );
  });

  // Claude Code's dialog as the Host offers it: Yes, the row that saves the request's
  // suggestions, and No, which takes what to tell Claude.
  const CLAUDE_BASH = {
    id: "mkdir",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: "mkdir out" },
    detail: { type: "shell", command: "mkdir out" },
    actions: [
      {
        id: "yes",
        label: "Yes",
        labelText: { kind: "claude.approval.yes" },
        behavior: "allow",
        variant: "primary",
      },
      {
        id: "yes-dont-ask-again",
        label: "Yes, and don't ask again for mkdir commands in ~/app",
        labelText: {
          kind: "claude.approval.commands",
          params: { commands: "mkdir", cwd: "~/app" },
        },
        behavior: "allow",
      },
      {
        id: "no",
        label: "No",
        labelText: { kind: "claude.approval.no" },
        behavior: "deny",
        variant: "danger",
        input: {
          placeholder: "and tell Claude what to do differently",
          placeholderText: { kind: "claude.approval.noInput" },
        },
      },
    ],
  } satisfies AgentPermissionRequest;

  test("offers Claude Code's choices in the App's language and sends the one chosen", () => {
    const { respond } = show([CLAUDE_BASH]);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "예",
      "예, ~/app에서 mkdir 명령은 다시 묻지 않기",
      "아니요",
    ]);
    press("예, ~/app에서 mkdir 명령은 다시 묻지 않기");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "mkdir",
      { behavior: "allow", selectedActionId: "yes-dont-ask-again" },
      15_000,
    );
  });

  test("a No that takes words sends them, and Enter in its field chooses it", () => {
    const { respond } = show([CLAUDE_BASH]);
    const field = screen.getByRole("textbox", { name: "Claude에게 다르게 할 일을 알려 주세요" });
    fireEvent.input(field, { target: { value: "  use mkdir -p  " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "mkdir",
      { behavior: "deny", selectedActionId: "no", message: "use mkdir -p" },
      15_000,
    );
  });

  test("a No left blank sends no words", () => {
    const { respond } = show([CLAUDE_BASH]);
    press("아니요");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "mkdir",
      { behavior: "deny", selectedActionId: "no" },
      15_000,
    );
  });

  test("names each of a file tool's session grants as the terminal joins them", () => {
    show([
      {
        ...CLAUDE_BASH,
        name: "Write",
        actions: [
          {
            id: "yes-dont-ask-again",
            label: "Yes, and switch to accept edits …; Yes, and always allow access to /tmp/out …",
            labelText: {
              kind: "claude.approval.session",
              params: { acceptEdits: "true", directories: "/tmp/out" },
            },
            behavior: "allow",
          },
        ],
      },
    ]);
    screen.getByRole("button", {
      name: "예, 이 세션 동안 파일 편집 허용(파일 편집과 흔한 파일 명령 자동 승인)으로 전환; 예, 이 세션 동안 /tmp/out에 항상 접근 허용",
    });
  });

  test("says under a choice what it does where the agent says it", () => {
    show([
      {
        id: "mcp",
        provider: "codex",
        name: "CodexMcpElicitation",
        kind: "tool",
        title: "MCP approval: docs",
        actions: [
          {
            id: "accept",
            label: "Allow",
            labelText: { kind: "codex.approval.mcp.allow" },
            description: "Run the tool and continue",
            descriptionText: { kind: "codex.approval.mcp.toolAllow" },
            behavior: "allow",
          },
          {
            id: "cancel",
            label: "Cancel",
            labelText: { kind: "codex.approval.mcp.cancel" },
            description: "Cancel this tool call",
            descriptionText: { kind: "codex.approval.mcp.toolCancel" },
            behavior: "deny",
          },
        ],
      },
    ]);
    expect(
      screen.getByRole("button", { name: "허용", description: "도구를 실행하고 계속합니다" })
        .textContent,
    ).toBe("허용도구를 실행하고 계속합니다");
    expect(screen.getByRole("button", { name: "취소" }).dataset.testid).toBe(
      "permission-request-deny",
    );
  });

  test("answers once while the Host has not taken the first answer", () => {
    const { respond } = show([NEW_FILE], { answer: () => new Promise(() => {}) });
    press("Allow");
    const allow = screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement;
    expect(allow.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(allow.disabled).toBe(true);
    press("Deny");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  test("shows an inline danger notice when the Host rejects an approval answer and can retry", async () => {
    const { respond } = show([NEW_FILE], {
      answer: vi
        .fn<() => Promise<unknown>>()
        .mockRejectedValueOnce(new Error("Host did not take the answer"))
        .mockResolvedValueOnce({}),
    });
    press("Allow");
    await settle();
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe("응답을 보내지 못했습니다. 다시 선택해 주세요.");
    expect(error.parentElement?.classList.contains("bg-danger-surface")).toBe(true);
    press("Allow");
    expect(respond).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("groups approval choices by behavior, preserves their order and fills the first allow", () => {
    const actions = [
      { id: "deny", label: "Reject", behavior: "deny" },
      { id: "unmarked", label: "Unmarked", behavior: "allow" },
      { id: "primary", label: "Primary", behavior: "allow", variant: "primary" },
      { id: "also-primary", label: "Also primary", behavior: "allow", variant: "primary" },
      { id: "deny-always", label: "Always reject", behavior: "deny" },
    ] as const;
    show([{ ...NEW_FILE, actions: [...actions] }]);
    expect(
      screen.getAllByRole("button").map((button) => [button.textContent, button.dataset.variant]),
    ).toEqual([
      ["Unmarked", "default"],
      ["Primary", "secondary"],
      ["Also primary", "secondary"],
      ["Reject", "outline"],
      ["Always reject", "outline"],
    ]);
  });

  test("shows an answerable request's unknown input in an expanded disclosure", async () => {
    const input = { permissions: { network: { enabled: true } } };
    show([
      {
        ...NEW_FILE,
        description: JSON.stringify(input, null, 2),
        detail: { type: "unknown", input, output: null },
      },
    ]);
    const details = screen.getByRole("button", { name: "세부 정보", expanded: true });
    expect(screen.getAllByText(/"enabled": true/)).toHaveLength(1);
    details.click();
    await frames();
    expect(screen.queryByText(/"enabled": true/)).toBeNull();
  });

  test("keeps a repeated unsupported description visible and folds the remaining raw data", () => {
    const input = "Unsupported input";
    show([
      {
        ...NEW_FILE,
        kind: "unsupported",
        description: input,
        detail: { type: "unknown", input, output: "Extra data" },
      },
    ]);
    const details = screen.getByRole("button", { name: "세부 정보", expanded: false });
    expect(screen.getAllByText(input)).toHaveLength(1);
    expect(screen.queryByText("Extra data")).toBeNull();
    details.click();
    expect(screen.getAllByText(input)).toHaveLength(1);
    expect(screen.getByText("Extra data")).toBeTruthy();
  });

  test.each([
    { type: "shell", command: "git status", output: "Clean" },
    { type: "read", filePath: "/project/config.ts" },
    { type: "plain_text", text: "Use the system editor" },
    { type: "plan", text: "Run the tests" },
  ] as const)("shows a repeated $type description only in the detail", (detail) => {
    const summary =
      detail.type === "shell" ? detail.command : detail.type === "read" ? "config.ts" : detail.text;
    show([{ ...NEW_FILE, title: "Request", description: ` ${summary} `, detail }], {
      cwd: "/project",
    });
    expect(screen.getAllByText(summary, { exact: true })).toHaveLength(1);
  });

  test("names a runtime's request in the App's language and keeps the agent's reason", () => {
    show([
      AgentPermissionRequestPayloadSchema.parse({
        id: "codex",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
        title: "Run command: git restore README.md",
        titleText: { kind: "codex.runCommandOf", params: { command: "git restore README.md" } },
        description: "requires escalated permissions",
        detail: { type: "shell", command: "git restore README.md" },
      }),
    ]);
    expect(screen.getByText("명령 실행: git restore README.md")).toBeTruthy();
    expect(screen.getByText("requires escalated permissions")).toBeTruthy();
  });

  test("keeps the runtime's English for a text the App does not know", () => {
    show([
      AgentPermissionRequestPayloadSchema.parse({
        id: "new",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
        title: "Run command: make",
        titleText: { kind: "codex.runSomethingNew", params: { command: "make" } },
        description: "Needs approval",
        descriptionText: { kind: 7 },
      }),
    ]);
    expect(screen.getByText("Run command: make")).toBeTruthy();
    expect(screen.getByText("Needs approval")).toBeTruthy();
  });

  test("folds the plan it carries under the proposed plan's title", async () => {
    show([
      {
        id: "mode",
        provider: "codex",
        name: "mode",
        kind: "tool",
        title: "Switch mode",
        input: { plan: "## After the switch" },
      },
    ]);
    const title = screen.getByRole("button", { name: "제안된 계획" });
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("heading", { name: "After the switch" })).toBeTruthy();
    title.click();
    await frames();
    expect(screen.queryByRole("heading", { name: "After the switch" })).toBeNull();
  });
});

describe("a plan to approve", () => {
  const PLAN = {
    id: "plan",
    provider: "claude",
    name: "ExitPlanMode",
    kind: "plan",
    title: "Plan",
    description: "Leaves plan mode",
    input: { plan: "## Tidy the alerts" },
  } satisfies AgentPermissionRequest;

  test("shows its plan and description, folds them and keeps its actions", async () => {
    const { respond } = show([PLAN]);
    screen.getByRole("heading", { name: "Tidy the alerts" });
    screen.getByText("Leaves plan mode");
    screen.getByRole("button", { name: "계획" }).click();
    await frames();
    expect(screen.queryByText("Leaves plan mode")).toBeNull();
    press("구현");
    expect(respond).toHaveBeenCalledWith(
      "pane",
      "plan",
      { behavior: "allow", selectedActionId: "accept" },
      15_000,
    );
  });

  test("prefers the Host's plan text and names the provider's actions by what they do", () => {
    show([
      {
        ...PLAN,
        metadata: { planText: "## From the Host" },
        actions: [
          { id: "reject", label: "Reject", behavior: "deny", intent: "dismiss" },
          { id: "implement", label: "Implement", behavior: "allow", intent: "implement" },
          {
            id: "implement_resume",
            label: "Implement with Bypass",
            labelText: {
              kind: "claude.implementWithMode",
              params: { mode: "bypassPermissions", modeLabel: "Bypass" },
            },
            behavior: "allow",
            intent: "implement_resume",
          },
        ],
      },
    ]);
    screen.getByRole("heading", { name: "From the Host" });
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.textContent)
        .slice(1),
    ).toEqual(["구현", "권한 확인 건너뛰기로 구현", "거부"]);
    expect(screen.getByRole("button", { name: "구현" }).dataset.testid).toBe(
      "permission-request-accept",
    );
    expect(screen.getByRole("button", { name: "권한 확인 건너뛰기로 구현" }).dataset.testid).toBe(
      "permission-request-action-implement_resume",
    );
  });

  test("describes Codex's plan approval in the App's language", () => {
    const { container } = show([
      {
        ...PLAN,
        provider: "codex",
        description: "Review the proposed plan before implementation starts.",
        descriptionText: { kind: "codex.planReview" },
      },
    ]);
    expect(container.textContent).toContain("구현을 시작하기 전에 제안된 계획을 검토하세요.");
  });
});

describe("a request the conversation cannot answer", () => {
  test("shows its kind, what it asks and carried, and offers only to decline it", () => {
    const { container, respond } = show([
      AgentPermissionRequestPayloadSchema.parse({
        id: "unknown",
        provider: "codex",
        name: "item/permissions/requestApproval",
        kind: "unsupported",
        title: "Unsupported request: item/permissions/requestApproval",
        description: "Needs network access to install dependencies",
        detail: { type: "plain_text", text: '{\n  "network": {\n    "enabled": true\n  }\n}' },
        actions: [{ id: "decline", label: "Decline", behavior: "deny", variant: "danger" }],
        metadata: { threadId: "thread-1", turnId: "turn-1" },
      }),
    ]);
    const card = screen.getByTestId("unsupported-request");
    expect(card.textContent).toContain("지원하지 않는 요청: item/permissions/requestApproval");
    expect(card.textContent).toContain("Needs network access to install dependencies");
    expect(card.textContent).not.toContain('"enabled": true');
    expect(
      screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(["세부 정보", "거절"]);
    press("세부 정보");
    expect(card.textContent).toContain('"enabled": true');
    expect(container.textContent).not.toContain("에이전트가 어떻게 진행할지 선택하세요.");
    press("거절");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "pane",
      "unknown",
      { behavior: "deny", selectedActionId: "decline" },
      15_000,
    );
  });
});

describe("a plan in the conversation", () => {
  test.each([
    ["approved", "승인된 계획", "true"],
    [undefined, "계획", "true"],
    ["rejected", "거부된 계획", "false"],
    ["canceled", "취소된 계획", "false"],
  ] as const)("%s is titled %s and starts open: %s", (outcome, title, open) => {
    mountView(PlanCard, { text: "## Steps", outcome, links });
    expect(screen.getByRole("button", { name: title }).getAttribute("aria-expanded")).toBe(open);
    expect(screen.queryAllByRole("heading", { name: "Steps" })).toHaveLength(
      open === "true" ? 1 : 0,
    );
  });

  test("starts over when its outcome changes", async () => {
    const { props } = mountView(PlanCard, {
      text: "## Steps",
      outcome: "pending" as PlanState,
      links,
    });
    screen.getByRole("button", { name: "계획" }).click();
    await frames();
    expect(screen.queryByRole("heading", { name: "Steps" })).toBeNull();
    props.set({ text: "## Steps", outcome: "approved", links });
    expect(screen.getByRole("button", { name: "승인된 계획" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    props.set({ text: "## Steps", outcome: "rejected", links });
    expect(screen.getByRole("button", { name: "거부된 계획" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });
});
