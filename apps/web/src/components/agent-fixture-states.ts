import type {
  AgentOptionControl,
  AgentPermissionRequest,
  AgentTurnRetry,
  AgentTurnStatus,
  AgentUsage,
  AgentUsageWarning,
  AgentWarning,
} from "@stoa/agent-protocol/agent-types";
import type { AgentTimelineFetchResult, HostBackgroundTask } from "@stoa/agent-protocol/host-wire";

import { fixtureTimestamp } from "./agent-fixture-clock";

/** Development-only conversations for `/?agentFixtures=stoa&state=<name>`, in the wire shapes a
 * Host sends: the Host timeline rows, pending permissions and provider subagents, and the Stoa
 * images of an attach snapshot. */

export type FixtureRow = AgentTimelineFetchResult["rows"][number];
export type FixtureItem = FixtureRow["item"];

export const FIXTURE_CONTROLS = {
  finishBackgroundCommand: "백그라운드 명령 하나 종료",
  refuseWrites: "쓰기 막기",
  changeOnDisk: "디스크에서 바꾸기",
  failListing: "목록 실패",
} as const;

export interface FixtureSubagent {
  id: string;
  provider: string;
  status: "running" | "completed" | "failed" | "canceled";
  title: string;
  /** The task the subagent was given, which names its row when present. */
  description?: string;
  /** The provider's compact facts, under the row's name. */
  subtitle?: string;
  createdAt: string;
  updatedAt: string;
  /** The subagent that started this one, for a subagent's own subagents. */
  parentSubagentId?: string;
}

/** A provider's mode or thinking option, as the Host lists it. */
interface FixtureChoice {
  id: string;
  label: string;
}

/** The agent the fixture Host runs: its provider, what it runs now and what its provider offers. */
export interface FixtureAgent {
  provider: string;
  model: string;
  modeId: string;
  thinkingOptionId: string | null;
  /** The image formats the provider names for its agent. */
  imageMimeTypes?: string[];
  /** Whether the provider saves choices into its own settings. */
  supportsNativeSettings?: boolean;
  modes: FixtureChoice[];
  models: {
    id: string;
    label: string;
    description?: string;
    thinkingOptions?: FixtureChoice[];
    defaultThinkingOptionId?: string;
    /** The model the provider's catalog marks as its own default. */
    isDefault?: boolean;
  }[];
}

/** The Codex agent most states run. */
export const CODEX_AGENT: FixtureAgent = {
  provider: "codex",
  model: "gpt-5.4",
  modeId: "default",
  thinkingOptionId: null,
  imageMimeTypes: ["image/jpeg", "image/png", "image/gif", "image/webp", "image/tiff"],
  modes: [
    { id: "default", label: "Default" },
    { id: "full-access", label: "Full access" },
  ],
  models: [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      // Codex's own default, which its catalog marks.
      isDefault: true,
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
    { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  ],
};

/** A Claude Code agent, with the modes, models and effort levels its provider reports. */
export const CLAUDE_AGENT: FixtureAgent = {
  provider: "claude",
  model: "claude-opus-5-5",
  modeId: "default",
  thinkingOptionId: "medium",
  imageMimeTypes: ["image/jpeg", "image/png", "image/gif", "image/webp"],
  modes: [
    { id: "plan", label: "Plan Mode" },
    { id: "default", label: "Always Ask" },
    { id: "acceptEdits", label: "Accept File Edits" },
    { id: "auto", label: "Auto mode" },
    { id: "bypassPermissions", label: "Bypass" },
  ],
  models: [
    {
      id: "claude-opus-5-5",
      label: "Opus 5.5",
      description: "Opus 5.5 · Latest release",
      isDefault: true,
      defaultThinkingOptionId: "medium",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    },
    {
      id: "claude-sonnet-5",
      label: "Sonnet 5",
      description: "Sonnet 5 · Fast everyday model",
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
  ],
};

/** Claude's fast mode, as its provider defines the control. */
const CLAUDE_FAST_MODE: AgentOptionControl = {
  type: "toggle",
  key: "fast_mode",
  label: "Fast",
  description: "Lower latency responses at higher token cost",
  tooltip: "Toggle fast mode",
};

/** Codex's speed tiers and plan mode, as its provider defines the controls. */
const CODEX_CONTROLS: AgentOptionControl[] = [
  {
    type: "select",
    key: "service_tier",
    label: "Speed",
    description: "Choose processing speed. Faster tiers increase usage.",
    tooltip: "Select speed",
    desktopTrigger: "icon",
    defaultValue: "default",
    choices: [
      { value: "default", label: "Normal" },
      { value: "fast", label: "Fast" },
    ],
  },
  {
    type: "toggle",
    key: "plan_mode",
    label: "Plan",
    description: "Switch Codex into planning-only collaboration mode",
    tooltip: "Toggle plan mode",
  },
];

/** What the fixture Host holds for one Pane. */
export interface FixtureConversation {
  /** The agent the Pane runs. */
  agent: FixtureAgent;
  /** The other providers the Host offers a new agent. */
  otherProviders: FixtureAgent[];
  /** The conversation's title, as the agent names it. */
  title?: string;
  /** The agent's last reported usage, which its context window meter shows. */
  usage?: AgentUsage;
  /** The usage limit the agent warns about, resetting this many days after the page opens. */
  usageWarning?: Omit<AgentUsageWarning, "resetsAt"> & { resetsInDays: number };
  /** The warnings the agent reported. */
  warnings?: AgentWarning[];
  backgroundTasks?: HostBackgroundTask[];
  rows: FixtureRow[];
  /** Why the agent a typed command started did not start, as the Host answers `launchStatus`. */
  launchFailure?: string;
  lifecycle: "idle" | "running" | "error";
  /** A seeded running turn whose prompt is among the timeline rows. */
  activeTurn?: { turnId: string; startedAt: string };
  pendingPermissions: AgentPermissionRequest[];
  subagents: FixtureSubagent[];
  /** The rows of each provider subagent's own conversation. */
  subagentRows: Record<string, FixtureRow[]>;
  /** The provider option controls the agent offers, with their starting values. */
  controls: AgentOptionControl[];
  options: Record<string, unknown>;
  /** When the agent was archived, as the original client marks it while archiving. */
  archivedAt?: string;
  /** A failed request the running turn waits to retry, due this many seconds after the page opens. */
  turnRetry?: Omit<AgentTurnRetry, "retryAt"> & { inSeconds: number };
  /** What the running turn waits on, in the agent's words. */
  turnStatus?: AgentTurnStatus;
}

/** How the fixture page shows a state: the Agent Pane, one of its work Panes or a page. */
export type FixtureSurface =
  | "agent"
  | "readonly"
  | "subagent"
  | "draft"
  | "launching"
  | "file"
  | "files"
  | "settings"
  | "pane-error"
  | "host-update-required";

export interface FixtureState {
  label: string;
  surface: FixtureSurface;
  conversation: () => FixtureConversation;
}

/** Timeline rows for `turns`, each a turn's items in order. */
export function timeline(turns: FixtureItem[][], firstSeq = 1): FixtureRow[] {
  let seq = firstSeq - 1;
  const end = seq + turns.reduce((count, items) => count + items.length, 0);
  return turns.flatMap((items, turn) =>
    items.map((item) => {
      seq += 1;
      return {
        seq,
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
        timestamp: fixtureTimestamp(seq - end - 10),
        turnId: `turn-${turn}`,
        item,
      };
    }),
  );
}

const user = (messageId: string, text: string): FixtureItem => ({
  type: "user_message",
  messageId,
  text,
});
const assistant = (messageId: string, text: string): FixtureItem => ({
  type: "assistant_message",
  messageId,
  text,
});

function conversation(partial: Partial<FixtureConversation>): FixtureConversation {
  return {
    agent: CODEX_AGENT,
    otherProviders: [],
    rows: [],
    lifecycle: "idle",
    pendingPermissions: [],
    subagents: [],
    subagentRows: {},
    controls: [],
    options: {},
    ...partial,
  };
}

/** The long history the fixture always had: 130 answered turns, the last with file links,
 * Korean emphasis and a table, then the agent's task list. */
function historyRows(): FixtureRow[] {
  const rows: FixtureRow[] = Array.from({ length: 260 }, (_, seq) => ({
    seq: seq + 1,
    seqStart: seq + 1,
    seqEnd: seq + 1,
    sourceSeqRanges: [{ startSeq: seq + 1, endSeq: seq + 1 }],
    collapsed: [],
    timestamp: fixtureTimestamp(seq - 270),
    turnId: `turn-${Math.floor(seq / 2)}`,
    item:
      seq % 2
        ? assistant(
            `message-${seq}`,
            [
              `응답 ${Math.floor(seq / 2)}\n\n**the Host 원본 화면**에서 대화를 확인합니다.\n\n\`\`\`typescript\nconst value = ${seq};\n\`\`\``,
              ...(seq === 259
                ? [
                    "[공백 파일](</fixture/My Report.md>)",
                    "[인코딩 파일](/fixture/My%20Report.md)",
                    "[한글 파일](<docs/한글 보고서.md>)",
                    "[일반 파일](/fixture/sample.md)",
                    "**설정(필수)**을 확인하세요. **“중요한 말”**이라고, **약 10~20%**를 표시합니다.",
                    "100~200 또는 200~300 / 100 ~ 200 또는 200 ~ 300",
                    "~삭제할 내용~과 ~~취소할 내용~~",
                    "www.example.com / user@example.com / README.md",
                    "| 항목 | 범위 |\n| --- | --- |\n| **설정(필수)** | 100~200 |",
                    // Nested lists, bold inline code and a quote, for selecting across blocks.
                    "임시 접속과 기기 등록을 나눕니다.\n\n- **등록 화면에 `이 브라우저 기억하기` 체크를 둡니다. 기본은 꺼져 있습니다.**\n  - 끈 채로 들어오면 임시 접속이 됩니다. 창을 닫으면 끝나고, 닫는 걸 잊어도 12시간이 지나면 끝납니다. 시크릿 창인지와 상관없이 같은 동작입니다.\n  - 켜면 계속 쓰는 기기로 등록됩니다.\n- **임시 접속은 기기 목록에 쌓이지 않습니다.** 접속 중일 때만 Host 설정에 따로 보이고, 끝나면 목록에서 사라집니다.\n\n> 남는 기기는 90일 동안 쓰지 않으면 지웁니다.",
                  ]
                : []),
            ].join("\n\n"),
          )
        : user(
            `message-${seq}`,
            `요청 ${Math.floor(seq / 2)}: 동기화와 알림 상태를 확인해 주세요.`,
          ),
  }));
  // The agent's task list, which the original panel shows as a track above the Composer.
  rows.push({
    seq: 261,
    seqStart: 261,
    seqEnd: 261,
    sourceSeqRanges: [{ startSeq: 261, endSeq: 261 }],
    collapsed: [],
    timestamp: fixtureTimestamp(-10),
    turnId: "turn-129",
    item: {
      type: "todo",
      items: [
        { text: "동기화 상태 확인", completed: true },
        { text: "알림 상태 확인", completed: false },
      ],
    },
  });
  return rows;
}

/** A finished provider subagent, which the original track lists above the Composer. */
const KEYBOARD_SUBAGENT: FixtureSubagent = {
  id: "fixture-subagent",
  provider: "claude",
  status: "completed",
  title: "키보드 레이아웃 분석",
  createdAt: fixtureTimestamp(-20),
  updatedAt: fixtureTimestamp(-20),
};
const KEYBOARD_SUBAGENT_ROWS = timeline([
  [
    user("subagent-prompt", "키보드 레이아웃을 바꾸는 코드를 찾아 원인을 정리해 주세요."),
    {
      type: "tool_call",
      callId: "subagent-read",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/fixture/src/keyboard.ts",
        content:
          "export function layoutFor(height: number) {\n  return height < 500 ? 'condensed' : 'full';\n}\n",
      },
    },
    assistant(
      "subagent-answer",
      "`src/keyboard.ts`의 `layoutFor`가 높이 500px 미만에서 Composer를 접습니다.",
    ),
  ],
]);

/** A fan-out mid-turn: two subagents still running, one failed, one canceled and the finished
 * keyboard subagent, most named by their task with the provider's facts under it. */
const MANY_SUBAGENTS: FixtureSubagent[] = [
  KEYBOARD_SUBAGENT,
  {
    id: "fixture-subagent-layout",
    provider: "claude",
    status: "running",
    title: "Explore",
    description: "레이아웃 전환 코드 찾기",
    subtitle: "Sonnet 5 · 도구 12회",
    createdAt: fixtureTimestamp(-19),
    updatedAt: fixtureTimestamp(-17),
  },
  {
    id: "fixture-subagent-tests",
    provider: "claude",
    status: "running",
    title: "general-purpose",
    description: "실패한 테스트 다시 실행",
    subtitle: "Opus 5.5 · 도구 4회",
    createdAt: fixtureTimestamp(-18),
    updatedAt: fixtureTimestamp(-16),
  },
  {
    id: "fixture-subagent-build",
    provider: "claude",
    status: "failed",
    title: "general-purpose",
    description: "빌드 로그 정리",
    createdAt: fixtureTimestamp(-17),
    updatedAt: fixtureTimestamp(-15),
  },
  {
    id: "fixture-subagent-config",
    provider: "claude",
    status: "canceled",
    title: "Explore",
    description: "오래된 설정 찾기",
    createdAt: fixtureTimestamp(-16),
    updatedAt: fixtureTimestamp(-14),
  },
];

/** The tracks states' task list one step on, as the agent reports it while it works. */
export const TRACKS_PROGRESS: FixtureItem = {
  type: "todo",
  items: [
    { text: "레이아웃 코드 분석", completed: true, status: "completed" },
    { text: "테스트 실패 원인 조사", completed: true, status: "completed" },
    {
      text: "수정 제안 정리",
      completed: false,
      status: "in_progress",
      activeForm: "수정 제안을 정리하는 중",
    },
  ],
};

export const COMMAND_APPROVAL: AgentPermissionRequest = {
  id: "approval",
  provider: "codex",
  kind: "tool",
  name: "Bash",
  title: "명령 실행 승인",
  description: "printf fixture",
  input: { command: "printf fixture" },
  detail: { type: "shell", command: "printf fixture" },
  actions: [
    { id: "accept", label: "허용", behavior: "allow", variant: "primary" },
    { id: "decline", label: "거절", behavior: "deny" },
  ],
};

/** Two questions, as the fixture's question button asks them. */
export const QUESTIONS: AgentPermissionRequest = {
  id: "question",
  provider: "codex",
  kind: "question",
  name: "AskUserQuestion",
  title: "여러 질문",
  input: {
    questions: [
      {
        id: "color",
        header: "색상",
        question: "어떤 색상을 사용할까요?",
        options: [
          { label: "파랑", description: "기본 색상" },
          { label: "초록", description: "대체 색상" },
        ],
      },
      {
        id: "size",
        header: "크기",
        question: "어떤 크기로 할까요?",
        options: [
          { label: "작게", description: "작은 화면" },
          { label: "크게", description: "큰 화면" },
        ],
      },
    ],
  },
};

/** Three questions, the last taking several answers. */
const MANY_QUESTIONS: AgentPermissionRequest = {
  ...QUESTIONS,
  title: "화면 설정 질문",
  input: {
    questions: [
      ...((QUESTIONS.input as { questions: unknown[] }).questions ?? []),
      {
        id: "features",
        header: "기능",
        question: "어떤 기능을 켤까요?",
        multiSelect: true,
        options: [
          { label: "알림", description: "작업이 끝나면 알림" },
          { label: "자동 저장", description: "입력을 자동으로 저장" },
        ],
      },
    ],
  },
};

const PLAN_TEXT =
  "## 재시도 설정 변경\n\n1. `src/config.ts`의 `retries`를 5로 올립니다.\n2. 설정 테스트를 실행합니다.\n3. `docs/retries.md`에 바뀐 값을 적습니다.";

const PLAN_APPROVAL: AgentPermissionRequest = {
  id: "plan",
  provider: "claude",
  kind: "plan",
  name: "ExitPlanMode",
  input: { plan: PLAN_TEXT },
};

/** The usage warning Codex's terminal draws in the conversation and counts with the others. */
const USAGE_WARNING = {
  message: "Heads up, you have less than 25% of your weekly limit left.",
  text: { kind: "codex.rateLimitWarning", params: { remaining: 25, limit: "weekly" } },
};

/**
 * Codex 0.170's warnings of each kind. The start's are what `codex app-server` reported for an
 * untrusted project with its own config, a deprecated and an under-development feature name, a
 * missing MCP command and a SKILL.md without a description (recorded), with a server that needs
 * a new login and one whose start was interrupted. After the first turn: the usage warning, an
 * automatic review that denied, strict review, Trusted Access for Cyber and a skills list that
 * found one more file in error.
 */
const WARNINGS: AgentWarning[] = [
  {
    source: "startup",
    details: [
      {
        message:
          "Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load.\n    1. /Users/me/projects/app/.codex\n       To load project-local config, hooks, and exec policies, add /Users/me/projects/app as a trusted project in /Users/me/.codex/config.toml.\n",
      },
    ],
  },
  {
    source: "startup",
    details: [{ message: "/Users/me/.codex/skills/broken/SKILL.md: missing field `description`" }],
  },
  {
    source: "deprecation",
    details: [
      {
        message:
          "`[features].codex_hooks` is deprecated. Use `[features].hooks` instead.\nEnable it with `--enable hooks` or `[features].hooks` in config.toml. See https://developers.openai.com/codex/config-basic#feature-flags for details.",
      },
    ],
  },
  {
    source: "startup",
    details: [
      {
        message:
          "Under-development features enabled: app_server_websocket_compression. Under-development features are incomplete and may behave unpredictably. To suppress this warning, set `suppress_unstable_features_warning = true` in /Users/me/.codex/config.toml.",
      },
    ],
  },
  {
    source: "mcpServer",
    server: "docs",
    reports: [
      {
        status: "failed",
        error:
          "MCP client for `docs` failed to start: MCP startup failed: No such file or directory (os error 2)",
        signInRequired: false,
      },
    ],
  },
  {
    source: "mcpServer",
    server: "tracker",
    reports: [
      {
        status: "failed",
        error: "The `tracker` MCP server is not logged in. Run `codex mcp login tracker`.",
        signInRequired: true,
      },
    ],
  },
  {
    source: "mcpServer",
    server: "slow",
    reports: [{ status: "cancelled", error: null, signInRequired: false }],
  },
  { source: "warning", details: [USAGE_WARNING] },
  {
    source: "warning",
    details: [{ message: "Automatic approval review denied the requested action." }],
  },
  {
    source: "warning",
    details: [
      {
        message:
          "This request requires additional safety checks, some tool calls might take extra time",
        text: { kind: "codex.warnings.strictReview" },
      },
    ],
  },
  {
    source: "warning",
    details: [
      {
        message:
          "Your conversations have multiple flags for possible cybersecurity risk. Responses may take longer because extra safety checks are on. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber",
        text: { kind: "codex.warnings.trustedAccessForCyber" },
      },
    ],
  },
  {
    source: "warning",
    details: [
      {
        message: "Skipped loading 1 skill(s) due to invalid SKILL.md files.",
        text: { kind: "codex.warnings.skippedSkills", params: { count: 1 } },
      },
    ],
  },
  {
    source: "warning",
    details: [{ message: "/Users/me/projects/app/.codex/skills/release/SKILL.md: invalid YAML" }],
  },
];

const shortTurn = (prompt: string) => [
  user("short-1", "설정 파일 구조를 알려 주세요."),
  assistant("short-2", "설정은 `src/config.ts` 한 곳에 있습니다."),
  user("short-3", prompt),
];

const TOOL_TURNS = (): FixtureItem[][] => [
  [
    user("tools-1", "테스트를 돌리고 재시도 횟수를 5로 올려 주세요."),
    {
      type: "tool_call",
      callId: "fixture-bash",
      name: "Bash",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "bun test src/config.test.ts",
        cwd: "/fixture",
        output: "src/config.test.ts:\n✓ reads the retry count\n\n 1 pass\n 0 fail",
        exitCode: 0,
      },
    },
    assistant("tools-2", "테스트가 통과합니다. 설정 파일을 읽겠습니다."),
    {
      type: "tool_call",
      callId: "fixture-read",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/fixture/src/config.ts",
        content: "export const retries = 3;\nexport const timeoutMs = 10_000;\n",
      },
    },
    assistant("tools-3", "재시도 횟수를 바꿉니다."),
    {
      type: "tool_call",
      callId: "fixture-edit",
      name: "Edit",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "/fixture/src/config.ts",
        oldString: "export const retries = 3;",
        newString: "export const retries = 5;",
        unifiedDiff:
          "--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1,2 +1,2 @@\n-export const retries = 3;\n+export const retries = 5;\n export const timeoutMs = 10_000;\n",
      },
    },
    assistant("tools-4", "바뀐 값을 문서에 적습니다."),
    {
      type: "tool_call",
      callId: "fixture-write",
      name: "Write",
      status: "completed",
      error: null,
      detail: {
        type: "write",
        filePath: "/fixture/docs/retries.md",
        content: "# 재시도\n\n요청은 최대 5번 다시 시도합니다.\n",
      },
    },
    assistant("tools-5", "테스트를 통과했고 `src/config.ts`의 재시도 횟수를 5로 올렸습니다."),
  ],
];

/** A turn whose agent reads and edits without a word between, so the calls fold into one row. */
const TOOL_GROUP_TURN = (): FixtureItem[] => {
  const [, , , read, , edit] = TOOL_TURNS()[0] ?? [];
  if (!read || !edit) throw new Error("The tool turn lost its read or edit");
  return [
    user("group-1", "재시도 횟수를 5로 올려 주세요."),
    read,
    edit,
    assistant("group-2", "재시도 횟수를 5로 올렸습니다."),
  ];
};

export const FIXTURE_DIAGRAM = "```mermaid\nflowchart LR\n  Host --> Server --> Device\n```";

const MARKDOWN = [
  "## 동기화 점검 결과",
  "알림 경로는 `deliver()`에서 시작합니다. 자세한 내용은 [공백 파일](</fixture/My Report.md>), [인코딩 파일](/fixture/My%20Report.md), [한글 파일](<docs/한글 보고서.md>), [일반 파일](/fixture/sample.md)에 있습니다. 문서는 [문서 폴더](docs)와 `~/projects/handoff/`에 모았습니다.",
  "```typescript\nexport async function deliver(event: Notification) {\n  await queue.push(event);\n}\n```",
  "| 단계 | 시간 |\n| --- | ---: |\n| 접수 | 12ms |\n| 전달 | 48ms |",
  FIXTURE_DIAGRAM,
  "- 접수는 **즉시** 확인합니다.\n- 전달은 기기마다 한 번만 합니다.\n  - 실패하면 다시 시도합니다.",
  "> 오래된 기기는 90일 뒤 지웁니다.",
  "자세한 내용은 https://example.com/docs 를 보세요.",
].join("\n\n");

/** An 8×8 blue PNG an answer embeds by its data URL. */
const ANSWER_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMQKX6GFTEMLQkAc1VbQdCzNBcAAAAASUVORK5CYII=";

/** Every Markdown element an answer can hold, one block each. */
const MARKDOWN_ELEMENTS = [
  "# 알림 설계",
  "### 전달 순서",
  "###### 참고 사항",
  "문단은 **굵게**, *기울임*, ~~두 물결 취소~~와 ~한 물결 취소~, `deliver()` 코드를 섞습니다. **설정(필수)**을 확인하세요.\n월~금 오전 9~오후 6시에 100~200건을 처리합니다.",
  "3. 셋째 단계부터 시작합니다.\n4. 넷째 단계입니다.\n   - 넷째 단계의 하위 항목입니다.",
  "- [x] 끝난 작업\n- [ ] 남은 작업",
  "> [!NOTE]\n> 알림은 기기마다 한 번만 보냅니다.",
  "> [!WARNING]\n> 오래된 기기는 지웁니다.",
  "> 인용한 문장입니다.",
  "| 왼쪽 | 가운데 | 오른쪽 |\n| :--- | :---: | ---: |\n| 접수 | 확인 | 12ms |",
  "---",
  `![작은 그림](${ANSWER_IMAGE})`,
  FIXTURE_DIAGRAM,
  '링크는 [명시 링크](https://example.com/explicit "설명 제목"), <https://example.com/auto>, www.example.org, https://example.com/bare. 그리고 `/fixture/src/config.ts` 파일입니다. [상위 폴더](../reports/board.png?v=2) [외부 앱](slack://open)',
  `\`\`\`python\ndef deliver(event):\n    return queue.push(event)  # ${"아주 긴 주석이 패널 너비를 넘어갑니다 ".repeat(6).trim()}\n\`\`\``,
].join("\n\n");

/** A turn that reads part of a file and edits a line wider than the Pane. */
const CODE_TURN = (): FixtureItem[] => [
  user("code-1", "긴 설정 줄을 고쳐 주세요."),
  {
    type: "tool_call",
    callId: "code-read",
    name: "Read",
    status: "completed",
    error: null,
    detail: {
      type: "read",
      filePath: "/fixture/src/routes.ts",
      offset: 98,
      content: `export const routes = {\n  notifications: "/v1/${"notifications/".repeat(12)}deliver",\n};\n`,
    },
  },
  assistant("code-2", "긴 경로를 줄입니다."),
  {
    type: "tool_call",
    callId: "code-edit",
    name: "Edit",
    status: "completed",
    error: null,
    detail: {
      type: "edit",
      filePath: "/fixture/src/routes.ts",
      oldString: "",
      newString: "",
      unifiedDiff: `--- a/src/routes.ts\n+++ b/src/routes.ts\n@@ -98,3 +98,3 @@\n export const routes = {\n-  notifications: "/v1/${"notifications/".repeat(12)}deliver",\n+  notifications: "/v1/notifications/deliver",\n };\n`,
    },
  },
  assistant("code-3", "경로를 줄였습니다."),
];

/** A question whose options carry a preview to compare before choosing. */
const PREVIEW_QUESTION: AgentPermissionRequest = {
  id: "preview-question",
  provider: "claude",
  kind: "question",
  name: "AskUserQuestion",
  title: "미리보기 질문",
  input: {
    questions: [
      {
        id: "layout",
        header: "배치",
        question: "어떤 배치로 할까요?",
        options: [
          { label: "세로", description: "한 줄에 하나", preview: "알림\n  기기 A\n  기기 B" },
          { label: "가로", description: "한 줄에 모두", preview: "알림 | 기기 A | 기기 B" },
        ],
      },
    ],
  },
};

/** A question answered in words, then one whose options leave room for an answer of the user's
 * own. */
const TEXT_QUESTIONS: AgentPermissionRequest = {
  id: "text-question",
  provider: "claude",
  kind: "question",
  name: "AskUserQuestion",
  title: "직접 답하는 질문",
  input: {
    questions: [
      {
        header: "이름",
        question: "새 브랜치 이름을 정해 주세요.",
        options: [],
      },
      {
        header: "범위",
        question: "어디까지 바꿀까요?",
        isOther: true,
        options: [
          { label: "설정만", description: "src/config.ts만" },
          { label: "설정과 문서", description: "docs까지" },
        ],
      },
    ],
  },
};

/** A question the user may leave blank, with its own name for skipping it. */
const OPTIONAL_QUESTION: AgentPermissionRequest = {
  id: "optional-question",
  provider: "codex",
  kind: "question",
  name: "request_user_input",
  title: "선택 질문",
  input: {
    questions: [
      {
        header: "메모",
        question: "다음 작업에 남길 메모가 있나요?",
        options: [],
        allowEmpty: true,
        placeholder: "메모를 적어 주세요",
        dismissLabel: "건너뛰기",
      },
    ],
  },
};

const ASYNC_QUESTION: AgentPermissionRequest = {
  id: "async-question",
  provider: "codex",
  kind: "question",
  name: "request_user_input_async",
  title: "어떤 배치로 할까요?",
  input: {
    questions: [
      {
        header: "1",
        question: "어떤 배치로 할까요?",
        options: [{ label: "세로" }, { label: "가로" }],
        allowOther: true,
      },
    ],
  },
};

const ANTIGRAVITY_QUESTION: AgentPermissionRequest = {
  id: "antigravity-question",
  provider: "antigravity",
  kind: "question",
  name: "ask_question",
  title: "Focus 모드에 넣을 기능 범위를 어떻게 잡을까요?",
  input: {
    structured: true,
    questions: [
      {
        id: "q1",
        header: "1",
        question: "Focus 모드에 넣을 기능 범위를 어떻게 잡을까요?",
        multiSelect: false,
        allowOther: true,
        options: [
          {
            label:
              "(Recommended) 화면 가리기(블랙아웃) 기능만 먼저 추가 (감마 0 + DDC 밝기 0, 재연결 시 유지)",
            value: "1",
          },
          {
            label: "화면 가리기 + 로컬 입력 차단·인증 복귀까지 자리 비움 모드로 함께 설계",
            value: "2",
          },
          {
            label: "화면 가리기 + DDC 완전 전원 끄기(D6=4) 옵션 둘 다 추가",
            value: "3",
          },
        ],
      },
      {
        id: "q2",
        header: "2",
        question: "블랙아웃을 어떻게 켜고 끄길 원하시나요?",
        multiSelect: true,
        allowOther: true,
        options: [
          {
            label: "(Recommended) 메뉴 막대 UI (전체·개별 모니터 토글 및 상태 표시)",
            value: "1",
          },
          {
            label: "CLI 제어 (원격·에이전트·스크립트에서 켜고 끄기 및 상태 조회)",
            value: "2",
          },
          {
            label: "전용 단축키로 토글 (전체 블랙아웃 상태에서도 로컬 복구)",
            value: "3",
          },
        ],
      },
    ],
  },
};

/** A question whose answer the fixture Host does not take, as a lost Host does. */
export const FAILING_QUESTION_ID = "failing-question";
const FAILING_QUESTION: AgentPermissionRequest = {
  id: FAILING_QUESTION_ID,
  provider: "claude",
  kind: "question",
  name: "AskUserQuestion",
  title: "응답 실패 질문",
  input: {
    questions: [
      {
        header: "확인",
        question: "이대로 진행할까요?",
        options: [{ label: "진행" }, { label: "중단" }],
      },
    ],
  },
};

/** A file edit waiting for approval with the change it makes and no actions of the provider's own,
 * and a mode switch carrying the plan it starts, with three actions. */
const EDIT_APPROVAL: AgentPermissionRequest = {
  id: "edit-approval",
  provider: "claude",
  kind: "tool",
  name: "Edit",
  title: "src/config.ts 편집",
  description: "재시도 횟수를 바꿉니다",
  input: { file_path: "/fixture/src/config.ts" },
  detail: {
    type: "edit",
    filePath: "/fixture/src/config.ts",
    oldString: "export const retries = 3;",
    newString: "export const retries = 5;",
    unifiedDiff:
      "--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1,2 +1,2 @@\n-export const retries = 3;\n+export const retries = 5;\n export const timeoutMs = 10_000;\n",
  },
};
/** `agy acp`'s approval to write a new file in the Pane's directory, as the Host sends it (patch
 * 0022): the file's text as added lines, and the tool call's row carrying the same change. */
const NEW_FILE_CHANGE = {
  type: "edit",
  filePath: "/fixture/notes.md",
  oldString: "",
  newString: "# Notes\n\nhello from agy",
} as const;
const NEW_FILE_APPROVAL: AgentPermissionRequest = {
  id: "new-file-approval",
  provider: "antigravity",
  kind: "tool",
  name: "edit",
  title: "File notes.md",
  detail: NEW_FILE_CHANGE,
  actions: [
    { id: "allow", label: "Allow", behavior: "allow" },
    { id: "deny", label: "Deny", behavior: "deny" },
  ],
};
const NEW_FILE_CALL: FixtureItem = {
  type: "tool_call",
  callId: "new-file-call",
  name: "edit",
  status: "running",
  error: null,
  detail: NEW_FILE_CHANGE,
  metadata: { kind: "edit", title: "File notes.md" },
};
const MODE_APPROVAL: AgentPermissionRequest = {
  id: "mode-approval",
  provider: "codex",
  kind: "tool",
  name: "switch_mode",
  title: "모드 전환 승인",
  input: { mode: "full-access" },
  metadata: { planText: "## 전환 뒤 할 일\n\n1. 의존성을 설치합니다." },
  actions: [
    { id: "accept", label: "허용", behavior: "allow", variant: "primary" },
    { id: "acceptForSession", label: "이번 세션 동안 허용", behavior: "allow" },
    { id: "decline", label: "거절", behavior: "deny", variant: "danger" },
  ],
};

/** What the agent reported that the conversation cannot draw, as a Host sends it (patch 0020):
 * a Claude Code notification, a newer Host's item of a type this App does not know, and a Codex
 * permission request the user can only decline. */
const UNSUPPORTED_NOTICE: FixtureItem = {
  type: "unsupported",
  provider: "claude",
  kind: "system/notification",
  raw: JSON.stringify(
    {
      type: "system",
      subtype: "notification",
      key: "mcp-failed",
      text: "MCP server docs failed to connect",
      priority: "high",
    },
    null,
    2,
  ),
};
/** The lines a Host draws for what Claude Code and Codex record beside messages and calls, as it
 * sends them: the terminal's English with the kind the App says them by. */
const RECORD_LINES: FixtureItem[] = [
  {
    type: "notification",
    level: "info",
    message: "Loaded CLAUDE.md",
    messageText: { kind: "claude.record.loaded", params: { path: "CLAUDE.md" } },
  },
  {
    type: "notification",
    level: "info",
    message: "Read docs/release.md (258 lines)",
    messageText: {
      kind: "claude.record.readLines",
      params: { path: "docs/release.md", count: 258 },
    },
  },
  {
    type: "notification",
    level: "info",
    message: 'Task "Build the Web bundle" still running in background',
    messageText: {
      kind: "claude.record.task.running",
      params: { description: "Build the Web bundle", status: "running" },
    },
  },
  {
    type: "notification",
    level: "error",
    message:
      "Ran 1 stop hook\nStop hook error: Agent hook condition was not met: Your last reply was in English.",
    messageText: {
      kind: "claude.stopHooks",
      params: {
        count: 1,
        detail:
          "Stop hook error: Agent hook condition was not met: Your last reply was in English.",
      },
    },
  },
  {
    type: "notification",
    level: "info",
    message: "Interacted with `/root`",
    markdown: true,
    messageText: { kind: "codex.subagentActivity.interacted", params: { agent: "/root" } },
  },
];
const FUTURE_ITEM = {
  type: "map_card",
  center: [37.5665, 126.978],
  label: "서울 시청",
} as unknown as FixtureItem;
const UNSUPPORTED_REQUEST: AgentPermissionRequest = {
  id: "unsupported-request",
  provider: "codex",
  kind: "unsupported",
  name: "item/permissions/requestApproval",
  title: "Unsupported request: item/permissions/requestApproval",
  description: "의존성을 설치하려면 network 접근이 필요합니다",
  detail: {
    type: "plain_text",
    text: JSON.stringify(
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "permissions-1",
        cwd: "/fixture",
        permissions: { network: { enabled: true }, fileSystem: null },
      },
      null,
      2,
    ),
  },
  actions: [{ id: "decline", label: "Decline", behavior: "deny", variant: "danger" }],
  metadata: { threadId: "thread-1", turnId: "turn-1" },
};

/** Claude Code's No, which takes what to tell Claude, as the Host offers it. */
const CLAUDE_NO = {
  id: "no",
  label: "No",
  labelText: { kind: "claude.approval.no" },
  behavior: "deny",
  variant: "danger",
  input: {
    placeholder: "and tell Claude what to do differently",
    placeholderText: { kind: "claude.approval.noInput" },
  },
} as const;

/** A plan waiting for approval with a description and Claude Code's choices for it. */
const DESCRIBED_PLAN: AgentPermissionRequest = {
  id: "described-plan",
  provider: "claude",
  kind: "plan",
  name: "ExitPlanMode",
  description: "계획 모드를 마칩니다",
  input: { plan: "## 알림 정리\n\n1. 중복 알림을 막습니다." },
  actions: [
    {
      id: "yes-acceptEdits",
      label: "Yes, auto-accept edits",
      labelText: { kind: "claude.plan.acceptEdits" },
      behavior: "allow",
      variant: "primary",
    },
    {
      id: "yes-default",
      label: "Yes, manually approve edits",
      labelText: { kind: "claude.plan.manual" },
      behavior: "allow",
    },
    {
      id: "no",
      label: "No, keep planning",
      labelText: { kind: "claude.plan.keepPlanning" },
      behavior: "deny",
      variant: "danger",
      input: {
        placeholder: "Tell Claude what to change",
        placeholderText: { kind: "claude.plan.keepPlanningInput" },
      },
    },
  ],
};

/** Claude Code's command approval with the row that saves its suggested rule. */
const CLAUDE_COMMAND_APPROVAL: AgentPermissionRequest = {
  id: "claude-command-approval",
  provider: "claude",
  kind: "tool",
  name: "Bash",
  title: "Bash",
  description: "출력 디렉터리를 만듭니다",
  input: { command: "mkdir -p build/out" },
  detail: { type: "shell", command: "mkdir -p build/out" },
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
      label: "Yes, and don't ask again for mkdir commands in ~/src/stoa",
      labelText: {
        kind: "claude.approval.commands",
        params: { commands: "mkdir", cwd: "~/src/stoa" },
      },
      behavior: "allow",
    },
    CLAUDE_NO,
  ],
};

/** Codex's command approval offering every decision its request can list. */
const CODEX_COMMAND_APPROVAL: AgentPermissionRequest = {
  id: "codex-command-approval",
  provider: "codex",
  kind: "tool",
  name: "CodexBash",
  title: "Run command: touch approve-me.txt",
  titleText: { kind: "codex.runCommandOf", params: { command: "touch approve-me.txt" } },
  description: "Write outside the workspace",
  detail: { type: "shell", command: "touch approve-me.txt" },
  actions: [
    {
      id: "accept",
      label: "Yes, proceed",
      labelText: { kind: "codex.approval.accept" },
      behavior: "allow",
      variant: "primary",
    },
    {
      id: "acceptWithExecpolicyAmendment",
      label: "Yes, and don't ask again for commands that start with `touch`",
      labelText: { kind: "codex.approval.acceptPrefix", params: { prefix: "touch" } },
      behavior: "allow",
    },
    {
      id: "acceptForSession",
      label: "Yes, and don't ask again for this command in this session",
      labelText: { kind: "codex.approval.acceptCommandForSession" },
      behavior: "allow",
    },
    {
      id: "decline",
      label: "No, continue without running it",
      labelText: { kind: "codex.approval.decline" },
      behavior: "deny",
    },
    {
      id: "cancel",
      label: "No, and tell Codex what to do differently",
      labelText: { kind: "codex.approval.cancel" },
      behavior: "deny",
      variant: "danger",
    },
  ],
};

/** Codex's MCP tool approval, whose choices say what they do. */
const CODEX_MCP_APPROVAL: AgentPermissionRequest = {
  id: "codex-mcp-approval",
  provider: "codex",
  kind: "tool",
  name: "CodexMcpElicitation",
  title: "MCP approval: docs",
  titleText: { kind: "codex.mcpApproval", params: { server: "docs" } },
  description: "Allow the docs server to run search?",
  input: { mode: "form", requestedSchema: { type: "object", properties: {} } },
  actions: [
    {
      id: "accept",
      label: "Allow",
      labelText: { kind: "codex.approval.mcp.allow" },
      description: "Run the tool and continue",
      descriptionText: { kind: "codex.approval.mcp.toolAllow" },
      behavior: "allow",
      variant: "primary",
    },
    {
      id: "acceptForSession",
      label: "Allow for this session",
      labelText: { kind: "codex.approval.mcp.acceptForSession" },
      description: "Run the tool and remember this choice for this session",
      descriptionText: { kind: "codex.approval.mcp.toolSession" },
      behavior: "allow",
    },
    {
      id: "cancel",
      label: "Cancel",
      labelText: { kind: "codex.approval.mcp.cancel" },
      description: "Cancel this tool call",
      descriptionText: { kind: "codex.approval.mcp.toolCancel" },
      behavior: "deny",
      variant: "danger",
    },
  ],
};

/** A resolved plan as the providers record it: Claude's and Codex's approvals under
 * `plan_approval`, approved or not, and Codex's own plan under `plan`. */
const planCall = (
  callId: string,
  text: string,
  status: "completed" | "canceled",
  approved?: boolean,
): FixtureItem => ({
  type: "tool_call",
  callId,
  name: approved === undefined && status === "completed" ? "plan" : "plan_approval",
  status,
  error: null,
  detail: { type: "plan", text },
  ...(approved === undefined ? {} : { metadata: { approved } }),
});

/** A finished turn with every row kind the conversation draws besides answers and the common
 * tools: a failed command, a search, a fetch, an MCP call with its input and output, a call with
 * nothing to open, speech, notices, an error, the agent's task list and a compaction. */
const ROWS_TURNS = (): FixtureItem[][] => [
  [
    user("rows-1", "알림 경로를 점검하고 결과를 정리해 주세요."),
    {
      type: "tool_call",
      callId: "rows-speak",
      name: "speak",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: "알림 경로 점검을 시작합니다.", output: null },
    },
    {
      type: "tool_call",
      callId: "rows-lint",
      name: "Bash",
      status: "failed",
      error: "Command failed with exit code 1",
      detail: {
        type: "shell",
        command: "bun run lint",
        cwd: "/fixture",
        output: "src/notify.ts:12 사용하지 않는 변수",
        exitCode: 1,
      },
    },
    {
      type: "tool_call",
      callId: "rows-search",
      name: "Grep",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "deliver(",
        toolName: "grep",
        filePaths: ["src/notify.ts", "src/queue.ts"],
      },
    },
    {
      type: "tool_call",
      callId: "rows-fetch",
      name: "WebFetch",
      status: "completed",
      error: null,
      detail: {
        type: "fetch",
        url: "https://example.com/notify",
        result: "알림은 한 번만 보내야 합니다.",
      },
    },
    {
      type: "tool_call",
      callId: "rows-mcp",
      name: "mcp__tracker__get_issue",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { id: "STR-12" },
        output: { title: "알림 중복", state: "open" },
      },
    },
    {
      type: "tool_call",
      callId: "rows-empty",
      name: "Glob",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    },
    { type: "notification", level: "info", message: "Host가 알림 설정을 다시 읽었습니다." },
    { type: "notification", level: "warning", message: "알림 대기열이 거의 찼습니다." },
    { type: "error", message: "알림 서버에 연결하지 못했습니다." },
    {
      type: "todo",
      items: [
        { text: "알림 경로 확인", completed: false, status: "pending" },
        { text: "중복 원인 정리", completed: false, status: "pending" },
      ],
    },
    { type: "compaction", status: "completed", trigger: "auto" },
    assistant("rows-2", "알림 경로를 점검했습니다. 린트 오류 하나를 고쳐야 합니다."),
  ],
];

/** An answer longer than the conversation draws, which ends with a notice of its size. */
const LONG_ANSWER_TURN = (): FixtureItem[] => [
  user("long-1", "점검 기록 전체를 보여 주세요."),
  assistant(
    "long-2",
    Array.from(
      { length: 1200 },
      (_, line) => `알림 기록 ${line + 1}을 확인했고 중복 전송은 없었습니다.`,
    ).join("\n"),
  ),
];

const IMAGE_MESSAGE = "image-message";
/** One 2×2 PNG pixel block; the fixture serves it for the sent image. */
/** The download session the fixture Host opens for the image its record holds. */
export const FIXTURE_IMAGE_ID = "01900000-0000-7000-8000-00000000004c";
export const FIXTURE_IMAGE_MESSAGE = IMAGE_MESSAGE;
export const GENERATED_IMAGE_PATH = "/home/fixture/.codex/generated_images/생성된 그림 #1%.png";
export const LIVE_IMAGE_CALL = "fixture-live-image";

export function generatedImage(callId: string, path: string | null): FixtureItem {
  return {
    type: "tool_call",
    callId,
    name: "image_gen",
    status: path ? "completed" : "running",
    error: null,
    detail: { type: "image_generation", path: path ?? undefined },
  };
}

/** An Antigravity subagent the Host reads from agy's records: its role and type as its facts, the
 * task it was given as its name. */
const AGY_TASK = "흰 바탕에 빨간 원 하나를 그려 주세요.";
const AGY_SUBAGENT: FixtureSubagent = {
  id: "1acbbc75-b4a7-4a41-8f45-543d4bc3b14d",
  provider: "antigravity",
  status: "running",
  title: "Image Generator",
  description: AGY_TASK,
  subtitle: "Image Generator · image-generator",
  createdAt: fixtureTimestamp(-19),
  updatedAt: fixtureTimestamp(-16),
};
/** The parent's `invoke_subagent` call, which agy reports done at once. */
const AGY_PARENT_ROWS = timeline([
  [
    user("agy-ask", "빨간 원 그림을 하위 에이전트로 만들어 주세요."),
    {
      type: "tool_call",
      callId: "call_717761469403873654",
      name: "Run invoke_subagent",
      status: "completed",
      error: null,
      detail: { type: "sub_agent", subAgentType: "Image Generator", description: AGY_TASK },
    },
    assistant("step:3", "하위 에이전트가 그림을 마치면 알려 드릴게요."),
  ],
]);
/** The subagent's own conversation from its transcript: the task, a generated image, its report to
 * the parent and a later message from the parent. */
const AGY_SUBAGENT_ROWS = timeline([
  [
    user("agy-task", AGY_TASK),
    { type: "reasoning", text: "흰 바탕의 단순한 평면 원으로 그린다." },
    generatedImage("step:1:0", GENERATED_IMAGE_PATH),
    {
      type: "tool_call",
      callId: "step:3:0",
      name: "send_message",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          Message: "그림을 만들었습니다.",
          Recipient: "00d70c83-3d42-498c-bb4b-1dd9e8430316",
        },
        output: 'Message sent to "00d70c83-3d42-498c-bb4b-1dd9e8430316".',
      },
    },
    assistant("step:5", "그림 경로를 부모 에이전트에 보냈습니다."),
    {
      type: "user_message",
      messageId: "agy-followup",
      text: "배경을 조금 더 밝게 해 주세요.",
      sender: {
        kind: "agent",
        name: "00d70c83-3d42-498c-bb4b-1dd9e8430316",
        role: "coordinator",
      },
    },
  ],
]);

/** The long conversation the fixture opens without a state. */
const LONG_CONVERSATION: FixtureState = {
  label: "긴 대화",
  surface: "agent",
  conversation: () =>
    conversation({
      rows: historyRows(),
      subagents: [KEYBOARD_SUBAGENT],
      subagentRows: { [KEYBOARD_SUBAGENT.id]: KEYBOARD_SUBAGENT_ROWS },
    }),
};

export const FIXTURE_STATES: Record<string, FixtureState> = {
  conversation: LONG_CONVERSATION,
  tools: {
    label: "도구 호출",
    surface: "agent",
    conversation: () => conversation({ rows: timeline(TOOL_TURNS()) }),
  },
  rows: {
    label: "대화 줄",
    surface: "agent",
    conversation: () => conversation({ rows: timeline(ROWS_TURNS()) }),
  },
  "acp-feedback": {
    label: "ACP 진행과 실패",
    surface: "agent",
    conversation: () =>
      conversation({
        lifecycle: "running",
        rows: timeline([
          [
            user("acp-prompt", "빌드를 확인해 주세요."),
            ...["read", "read", "edit", "execute"].map(
              (acpKind, index): FixtureItem => ({
                type: "tool_call",
                callId: `acp-tool-${index}`,
                name: `ACP ${acpKind}`,
                status: "completed",
                error: null,
                detail: { type: "unknown", input: null, output: null },
                metadata: { acpKind, acpPaths: acpKind === "execute" ? [] : ["/fixture/main.rs"] },
              }),
            ),
            assistant("acp-progress", "파일을 확인하고 빌드를 시작했습니다."),
          ],
        ]).map((row) => ({ ...row, turnId: "fixture-live" })),
      }),
  },
  "acp-reloaded": {
    label: "ACP 다시 연 기록",
    surface: "agent",
    conversation: () =>
      conversation({
        lifecycle: "idle",
        rows: timeline([
          [
            user("acp-reloaded-q", "다시 연 Antigravity 대화입니다."),
            assistant("acp-reloaded-a", "원래 시각이 없는 복원된 답변입니다."),
          ],
        ]).map((row) => ({ ...row, timestamp: null })),
      }),
  },
  // What the ACP runtime makes of agy's tool calls: a diff, a command, a read, a written plan, its
  // step checklist, a compaction from its transcript, and an edit waiting for approval.
  "acp-tools": {
    label: "ACP 도구 상세와 승인",
    surface: "agent",
    conversation: () =>
      conversation({
        lifecycle: "running",
        rows: timeline([
          [
            user("acp-tools-q", "calc.py에 sub를 더하고 계획을 써 주세요."),
            {
              type: "todo",
              items: [
                { text: "Read calc.py", completed: true, status: "completed" },
                { text: "Add sub to calc.py", completed: false, status: "in_progress" },
              ],
            },
            ...(
              [
                [
                  "read",
                  {
                    type: "read",
                    filePath: "/fixture/calc.py",
                    content: "def add(a, b):\n    return a + b",
                    offset: 1,
                  },
                ],
                [
                  "edit",
                  {
                    type: "edit",
                    filePath: "/fixture/calc.py",
                    oldString: "def add(a, b):\n    return a + b\n",
                    newString:
                      "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n",
                  },
                ],
                [
                  "execute",
                  {
                    type: "shell",
                    command: "git status --short",
                    output: " M calc.py\n",
                    exitCode: 0,
                  },
                ],
                [
                  "edit",
                  {
                    type: "write",
                    filePath: "/fixture/implementation_plan.md",
                    content: "# Plan\n\n1. Add `sub`.\n2. Test it.\n",
                  },
                ],
              ] as const
            ).map(
              ([acpKind, detail], index): FixtureItem => ({
                type: "tool_call",
                callId: `acp-tools-${index}`,
                name: detail.type === "shell" ? detail.command : `File ${detail.filePath}`,
                status: "completed",
                error: null,
                detail,
                metadata: { acpKind, acpPaths: detail.type === "shell" ? [] : [detail.filePath] },
              }),
            ),
            { type: "compaction", status: "completed", trigger: "manual", preTokens: 18851 },
          ],
        ]).map((row) => ({ ...row, turnId: "fixture-live" })),
        pendingPermissions: [
          {
            id: "acp-edit-approval",
            provider: "codex",
            kind: "tool",
            name: "File calc.py",
            title: "File calc.py",
            actions: [
              { id: "allow", label: "Allow", behavior: "allow" },
              { id: "deny", label: "Deny", behavior: "deny" },
            ],
            detail: {
              type: "edit",
              filePath: "/fixture/calc.py",
              oldString: "    return a - b",
              newString: "    return a - b\n\ndef mul(a, b):\n    return a * b",
            },
          },
        ],
      }),
  },
  "long-answer": {
    label: "긴 답",
    surface: "agent",
    conversation: () => conversation({ rows: timeline([LONG_ANSWER_TURN()]) }),
  },
  "tool-group": {
    label: "연속 도구 호출",
    surface: "agent",
    conversation: () => conversation({ rows: timeline([TOOL_GROUP_TURN()]) }),
  },
  retry: {
    label: "API 재시도 대기",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([[user("retry-1", "빌드 실패 원인을 찾아 주세요.")]]),
        lifecycle: "running",
        turnRetry: {
          attempt: 3,
          maxRetries: 10,
          inSeconds: 40,
          errorStatus: 529,
          error: "overloaded",
        },
      }),
  },
  // Stoa patch 0041: local commands Claude Code recorded, and what they printed, as the terminal
  // draws them.
  "local-command": {
    label: "로컬 명령",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: CLAUDE_AGENT,
        rows: timeline([
          [
            user("command-1", "/model claude-haiku-5-5"),
            {
              type: "notification",
              level: "info",
              message: "Set model to `haiku (claude-haiku-5-5)`",
              markdown: true,
            },
          ],
          [
            user("command-2", "/context"),
            {
              type: "notification",
              level: "info",
              message: "## Context Usage\n\n**Model:** claude-haiku-5-5\n**Tokens:** 19k / 200k",
              markdown: true,
            },
          ],
          [
            user("command-3", "/model foo"),
            {
              type: "notification",
              level: "error",
              message: "Error: Unknown model `foo`",
              markdown: true,
            },
          ],
        ]),
      }),
  },
  "usage-warning": {
    label: "사용 한도 경고",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: CLAUDE_AGENT,
        rows: timeline([shortTurn("오늘 할 일을 정리해 주세요.")]),
        usageWarning: {
          limit: "seven_day",
          percentUsed: 94,
          thresholdPercent: null,
          resetsInDays: 4,
        },
      }),
  },
  warnings: {
    label: "Codex 경고",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("warnings-1", "문서 서버로 API 목록을 찾아 주세요."),
            {
              type: "todo",
              items: [
                { text: "API 목록 찾기", completed: true, status: "completed" },
                { text: "변경점 정리", completed: false, status: "pending" },
              ],
            },
            {
              type: "notification",
              level: "warning",
              message: USAGE_WARNING.message,
              messageText: USAGE_WARNING.text,
            },
            assistant("warnings-2", "`docs` 도구가 없어 저장소에서 직접 찾았습니다."),
          ],
        ]),
        warnings: WARNINGS,
      }),
  },
  reconnect: {
    label: "Codex 재연결",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([[user("reconnect-1", "테스트를 다시 돌려 주세요.")]]),
        lifecycle: "running",
        turnStatus: {
          message: "Reconnecting... 2/5",
          detail: "Stream disconnected before completion: error sending request for url",
        },
      }),
  },
  approval: {
    label: "명령 승인",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("빌드 출력을 확인해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [COMMAND_APPROVAL],
      }),
  },
  questions: {
    label: "여러 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("화면 색과 크기를 정해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [MANY_QUESTIONS],
      }),
  },
  plan: {
    label: "계획",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("plan-1", "지난번 계획대로 진행했나요?"),
            {
              type: "tool_call",
              callId: "fixture-plan-approved",
              name: "ExitPlanMode",
              status: "completed",
              error: null,
              detail: { type: "plan", text: "## 지난 계획\n\n1. 알림 경로를 정리합니다." },
              metadata: { approved: true },
            },
            assistant("plan-2", "네, 승인된 계획대로 알림 경로를 정리했습니다."),
          ],
          [user("plan-3", "재시도 설정을 바꾸는 계획을 세워 주세요.")],
        ]),
        lifecycle: "running",
        pendingPermissions: [PLAN_APPROVAL],
      }),
  },
  reasoning: {
    label: "추론",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("reasoning-1", "왜 알림이 두 번 오나요?"),
            {
              type: "reasoning",
              text: "알림은 Host와 Server가 각각 보낼 수 있다. 중복 제거 키가 turn마다 같은지 확인해야 한다.",
            },
            assistant(
              "reasoning-2",
              "turn이 다시 시작되면 중복 제거 키가 바뀌어 알림이 두 번 갑니다.",
            ),
          ],
        ]),
      }),
  },
  "many-modes": {
    label: "모드 검색",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: {
          ...CODEX_AGENT,
          modes: [
            ...CODEX_AGENT.modes,
            { id: "auto", label: "Auto" },
            { id: "auto-review", label: "Auto review" },
            { id: "read-only", label: "Read only" },
            { id: "review", label: "Review" },
            { id: "plan", label: "Plan" },
          ],
        },
        rows: timeline([shortTurn("알림 경로를 정리해 주세요.")]),
      }),
  },
  "background-commands": {
    label: "Codex 백그라운드 명령",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("background-1", "개발 서버와 로그 감시를 시작해 주세요."),
            assistant("background-2", "개발 서버와 로그 감시를 시작했습니다."),
          ],
        ]),
        backgroundTasks: [
          {
            id: "dev-server",
            kind: "shell",
            description: "mise exec -- bun run dev -- --host 127.0.0.1 --port 5175 --strictPort",
          },
          {
            id: "log-watch",
            kind: "shell",
            description: "tail -f /fixture/logs/development.log",
          },
        ],
      }),
  },
  tracks: {
    label: "할 일·하위 에이전트",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("tracks-1", "키보드 문제를 나눠서 조사해 주세요."),
            {
              type: "todo",
              items: [
                { text: "레이아웃 코드 분석", completed: true, status: "completed" },
                {
                  text: "테스트 실패 원인 조사",
                  completed: false,
                  status: "in_progress",
                  activeForm: "테스트 실패 원인을 조사하는 중",
                },
                { text: "수정 제안 정리", completed: false, status: "pending" },
              ],
            },
          ],
        ]),
        lifecycle: "running",
        subagents: [
          KEYBOARD_SUBAGENT,
          {
            id: "fixture-subagent-running",
            provider: "claude",
            status: "running",
            title: "테스트 실패 원인 조사",
            createdAt: fixtureTimestamp(-19),
            updatedAt: fixtureTimestamp(-18),
          },
        ],
        subagentRows: { [KEYBOARD_SUBAGENT.id]: KEYBOARD_SUBAGENT_ROWS },
      }),
  },
  "tracks-many": {
    label: "할 일·하위 에이전트 여럿",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("tracks-many-1", "키보드 문제를 여러 에이전트에게 나눠 맡겨 주세요."),
            {
              type: "todo",
              items: [
                { text: "재현 절차 정리", completed: true, status: "completed" },
                { text: "레이아웃 코드 분석", completed: true, status: "completed" },
                {
                  text: "테스트 실패 원인 조사",
                  completed: false,
                  status: "in_progress",
                  activeForm: "테스트 실패 원인을 조사하는 중",
                },
                { text: "수정 제안 정리", completed: false, status: "pending" },
                { text: "회귀 테스트 추가", completed: false, status: "pending" },
              ],
            },
          ],
        ]),
        lifecycle: "running",
        subagents: MANY_SUBAGENTS,
        subagentRows: { [KEYBOARD_SUBAGENT.id]: KEYBOARD_SUBAGENT_ROWS },
      }),
  },
  subagent: {
    label: "하위 대화 패널",
    surface: "subagent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("키보드 문제를 하위 에이전트에게 맡겨 주세요.")]),
        subagents: [
          { ...KEYBOARD_SUBAGENT, subtitle: "Explore · 키보드 코드 조사" },
          {
            id: "fixture-subagent-child",
            provider: "claude",
            status: "completed",
            title: "키 매핑 확인",
            createdAt: fixtureTimestamp(-20),
            updatedAt: fixtureTimestamp(-20),
            parentSubagentId: KEYBOARD_SUBAGENT.id,
          },
        ],
        subagentRows: { [KEYBOARD_SUBAGENT.id]: KEYBOARD_SUBAGENT_ROWS },
      }),
  },
  "antigravity-subagent": {
    label: "Antigravity 하위 에이전트",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: AGY_PARENT_ROWS,
        lifecycle: "running",
        subagents: [AGY_SUBAGENT],
        subagentRows: { [AGY_SUBAGENT.id]: AGY_SUBAGENT_ROWS },
      }),
  },
  "antigravity-subagent-pane": {
    label: "Antigravity 하위 대화 패널",
    surface: "subagent",
    conversation: () =>
      conversation({
        rows: AGY_PARENT_ROWS,
        lifecycle: "running",
        subagents: [AGY_SUBAGENT],
        subagentRows: { [AGY_SUBAGENT.id]: AGY_SUBAGENT_ROWS },
      }),
  },
  image: {
    label: "이미지 첨부",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            {
              ...user(IMAGE_MESSAGE, "이 화면에서 버튼이 겹쳐 보여요."),
              // The agent's record holds the first; it did not read the second (patch 0037).
              images: [{ mimeType: "image/png" }, { mimeType: "image/heic", omitted: true }],
            } as FixtureItem,
            assistant("image-2", "첨부한 화면에서 보내기 버튼이 입력란과 겹칩니다."),
          ],
        ]),
      }),
  },
  markdown: {
    label: "Markdown",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [user("markdown-1", "알림 경로를 정리해 주세요."), assistant("markdown-2", MARKDOWN)],
        ]),
      }),
  },
  "markdown-elements": {
    label: "Markdown 요소",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("elements-1", "알림 설계를 정리해 주세요."),
            assistant("elements-2", MARKDOWN_ELEMENTS),
          ],
        ]),
      }),
  },
  "inline-visualization": {
    label: "시각화",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("visualization-1", "전환율을 보여 주세요."),
            assistant(
              "visualization-2",
              [
                "회복 신호가 있습니다.",
                '\uE200visualize\uE202{"path":"/fixture/preview/chart.html"}\uE201',
                "비교 자료입니다.",
                '\uE200visualize\uE202{"path":"/fixture/preview/missing.html"}\uE201',
                '```text\n\uE200visualize\uE202{"path":"/fixture/preview/example.html"}\uE201\n```',
              ].join("\n\n"),
            ),
          ],
        ]),
      }),
  },
  "generated-image": {
    label: "Codex 생성 이미지",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("image-prompt", "그림으로 설명해 주세요."),
            {
              type: "tool_call",
              callId: "read-for-image",
              name: "CodexBash",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "cat README.md" },
            },
            generatedImage("image-from-history", GENERATED_IMAGE_PATH),
            generatedImage("missing-image", "/home/fixture/.codex/generated_images/deleted.png"),
            assistant("image-answer", "그림을 참고해 주세요."),
          ],
          [user("live-image-prompt", "다른 그림도 그려 주세요.")],
        ]).map((row) => (row.turnId === "turn-1" ? { ...row, turnId: "fixture-live" } : row)),
        lifecycle: "running",
      }),
  },
  code: {
    label: "코드와 diff",
    surface: "agent",
    conversation: () => conversation({ rows: timeline([CODE_TURN()]) }),
  },
  "question-preview": {
    label: "미리보기 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("알림 배치를 정해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [PREVIEW_QUESTION],
      }),
  },
  "question-text": {
    label: "직접 답하는 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("새 브랜치를 만들어 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [TEXT_QUESTIONS],
      }),
  },
  "question-optional": {
    label: "건너뛸 수 있는 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("작업을 마무리해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [OPTIONAL_QUESTION],
      }),
  },
  "question-failing": {
    label: "응답 실패 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("배포를 진행해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [FAILING_QUESTION],
      }),
  },
  "question-async": {
    label: "Codex 비동기 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("알림 배치를 정해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [ASYNC_QUESTION],
      }),
  },
  "question-antigravity": {
    label: "Antigravity 질문",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("아 됐다. 원격 데스크톱에서 보이는지 확인했어.")]),
        lifecycle: "running",
        pendingPermissions: [ANTIGRAVITY_QUESTION],
      }),
  },
  "acp-question-fallback": {
    label: "ACP 질문 Fallback",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("acp-fb-1", "아 됐다. 원격 데스크톱에서 보이는지 확인했어."),
            {
              type: "notification",
              level: "warning",
              message:
                "Fallback 표시: 질문 폼 대신 일반 텍스트로 표시되었습니다. (에이전트가 elicitation 폼 대신 채팅 텍스트로 fallback함)",
            },
            assistant(
              "acp-fb-2",
              "Focus 모드에 넣을 기능 범위를 어떻게 잡을까요?\n\n- [1] (Recommended) 화면 가리기(블랙아웃) 기능만 먼저 추가\n- [2] 자리 비움 모드로 함께 설계",
            ),
          ],
        ]),
        lifecycle: "idle",
      }),
  },
  approvals: {
    label: "편집·모드 승인",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("재시도 횟수를 5로 올려 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [EDIT_APPROVAL, MODE_APPROVAL],
      }),
  },
  "provider-approvals": {
    label: "에이전트별 승인 선택지",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("출력 디렉터리를 만들고 문서를 찾아 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [CLAUDE_COMMAND_APPROVAL, CODEX_COMMAND_APPROVAL, CODEX_MCP_APPROVAL],
      }),
  },
  "acp-approval": {
    label: "ACP 새 파일 승인",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([[...shortTurn("notes.md를 만들어 주세요."), NEW_FILE_CALL]]),
        lifecycle: "running",
        pendingPermissions: [NEW_FILE_APPROVAL],
      }),
  },
  unsupported: {
    label: "지원하지 않는 항목·요청",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("unsupported-1", "의존성을 설치하고 문서 서버를 확인해 주세요."),
            UNSUPPORTED_NOTICE,
            FUTURE_ITEM,
            assistant("unsupported-2", "문서 서버 연결을 확인하겠습니다."),
          ],
        ]),
        lifecycle: "running",
        pendingPermissions: [UNSUPPORTED_REQUEST],
      }),
  },
  "record-lines": {
    label: "기록 안내 줄",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("record-1", "배포 전에 문서를 확인해 주세요."),
            ...RECORD_LINES,
            assistant("record-2", "문서를 확인했습니다."),
          ],
        ]),
        lifecycle: "idle",
      }),
  },
  "turn-outcomes": {
    label: "실패·중단된 턴",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("failed-prompt", "배포 전에 문서를 확인해 주세요."),
            assistant("failed-answer", "배포 문서를 확인하고 있습니다."),
            { type: "turn_outcome", outcome: "failed" },
            { type: "error", message: "API 요청 한도에 도달했습니다." },
          ],
          [
            user("interrupted-prompt", "이어서 설정 파일을 살펴봐 주세요."),
            assistant("interrupted-answer", "설정 파일을 찾았습니다."),
            { type: "turn_outcome", outcome: "interrupted" },
            {
              type: "notification",
              level: "info",
              message: "Interrupted · What should Claude do instead?",
              messageText: { kind: "claude.turnInterrupted" },
            },
          ],
        ]),
      }),
  },
  "plan-outcomes": {
    label: "계획 결과",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user("plans-1", "알림 계획을 세 번 세워 주세요."),
            planCall(
              "plan-approved",
              "## 승인한 계획\n\n1. 알림 경로를 정리합니다.",
              "completed",
              true,
            ),
            assistant("plans-2", "첫 계획은 승인되었습니다."),
            planCall(
              "plan-rejected",
              "## 거부한 계획\n\n1. 알림을 모두 끕니다.",
              "completed",
              false,
            ),
            assistant("plans-3", "두 번째 계획은 거부되었습니다."),
            planCall("plan-canceled", "## 취소한 계획\n\n1. 알림 서버를 옮깁니다.", "canceled"),
            assistant("plans-4", "세 번째 계획은 취소되었습니다."),
            planCall("plan-codex", "## 세운 계획\n\n1. 알림 기록을 남깁니다.", "completed"),
            assistant("plans-5", "네 번째 계획을 세웠습니다."),
          ],
        ]),
        lifecycle: "running",
        pendingPermissions: [DESCRIBED_PLAN],
      }),
  },
  archived: {
    label: "보관된 에이전트",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("정리하고 끝내 주세요.")]),
        archivedAt: fixtureTimestamp(-5),
      }),
  },
  "archived-empty": {
    label: "빈 보관된 에이전트",
    surface: "agent",
    conversation: () => conversation({ archivedAt: fixtureTimestamp(-5) }),
  },
  running: {
    label: "실행 중",
    surface: "agent",
    conversation: () => {
      const rows = timeline([
        [
          user("running-1", "전체 테스트를 돌려 주세요."),
          {
            type: "tool_call",
            callId: "fixture-running",
            name: "Bash",
            status: "running",
            error: null,
            detail: {
              type: "shell",
              command: "bun run test",
              cwd: "/fixture",
              output: "src/config.test.ts:\n✓ reads the retry count",
            },
          },
        ],
      ]);
      const [prompt] = rows;
      if (!prompt?.turnId || !prompt.timestamp)
        throw new Error("Missing the running turn's prompt");
      return conversation({
        rows,
        lifecycle: "running",
        activeTurn: { turnId: prompt.turnId, startedAt: prompt.timestamp },
      });
    },
  },
  readonly: {
    label: "읽기 전용 공유",
    surface: "readonly",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("화면 색과 크기를 정해 주세요.")]),
        lifecycle: "running",
        pendingPermissions: [QUESTIONS],
      }),
  },
  messages: {
    label: "긴 메시지·에이전트 메시지",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([
          [
            user(
              "messages-long",
              Array.from(
                { length: 16 },
                (_, line) => `${line + 1}. 동기화 기록 ${line + 1}을 다시 확인해 주세요.`,
              ).join("\n"),
            ),
            assistant("messages-answer", "기록을 확인했습니다."),
          ],
          [
            {
              type: "tool_call",
              callId: "messages-peer",
              name: "SendMessage",
              status: "completed",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "fixture-reviewer", title: "리뷰 에이전트" },
                text: "리뷰를 마쳤습니다. 재시도 횟수만 확인해 주세요.",
              },
            },
            assistant("messages-peer-answer", "재시도 횟수를 확인하겠습니다."),
          ],
        ]),
      }),
  },
  handback: {
    label: "다른 에이전트가 보낸 메시지",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: CLAUDE_AGENT,
        rows: timeline([
          [
            user("handback-ask", "서브에이전트로 테스트를 돌려 주세요."),
            // Claude Code records a subagent's hand-back in the user's place with a peer origin.
            {
              type: "user_message",
              messageId: "handback-report",
              text: "테스트 12개가 모두 통과했습니다.",
              sender: { kind: "agent", name: "general-purpose", taskId: "a1", handback: true },
            },
            assistant(
              "handback-answer",
              "서브에이전트가 테스트 12개가 모두 통과했다고 알려 왔습니다.",
            ),
          ],
          [
            {
              type: "user_message",
              messageId: "handback-peer",
              text: "릴리스 노트를 검토해 주세요.",
              sender: { kind: "agent", name: "docs-session" },
            },
            assistant("handback-peer-answer", "릴리스 노트를 검토하겠습니다."),
          ],
        ]),
      }),
  },
  controls: {
    label: "옵션 컨트롤",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("답을 빠르게 받아 볼게요.")]),
        controls: [
          { type: "toggle", key: "fast_mode", label: "Fast", defaultValue: false },
          {
            type: "select",
            key: "effort",
            label: "Effort",
            defaultValue: "balanced",
            choices: [
              { value: "quick", label: "Quick", description: "짧게 답합니다" },
              { value: "balanced", label: "Balanced", description: "속도와 깊이를 맞춥니다" },
              { value: "thorough", label: "Thorough", description: "끝까지 확인합니다" },
            ],
          },
        ],
        options: { fast_mode: false, effort: "balanced" },
      }),
  },
  claude: {
    label: "Claude 컨트롤",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: CLAUDE_AGENT,
        rows: timeline([shortTurn("설정 화면을 정리해 주세요.")]),
        controls: [CLAUDE_FAST_MODE],
        options: { fast_mode: false },
        usage: {
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 84_000,
          totalCostUsd: 1.234,
        },
      }),
  },
  codex: {
    label: "Codex 컨트롤",
    surface: "agent",
    conversation: () =>
      conversation({
        rows: timeline([shortTurn("재시도 설정을 바꿔 주세요.")]),
        controls: CODEX_CONTROLS,
        options: { service_tier: "default", plan_mode: false },
      }),
  },
  "codex-speed-settings": {
    label: "Codex 속도 기본 설정",
    surface: "agent",
    conversation: () =>
      conversation({
        controls: CODEX_CONTROLS.map((control) =>
          control.type === "select"
            ? { ...control, inheritsSettings: true, defaultValue: "fast" }
            : control,
        ),
      }),
  },
  "claude-speed-settings": {
    label: "Claude 빠른 모드 기본 설정",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: CLAUDE_AGENT,
        controls: [{ ...CLAUDE_FAST_MODE, inheritsSettings: true, defaultValue: true }],
      }),
  },
  draft: { label: "새 Agent", surface: "draft", conversation: () => conversation({}) },
  launching: {
    label: "터미널에서 시작 중인 Agent",
    surface: "launching",
    conversation: () => conversation({}),
  },
  "launch-failed": {
    label: "터미널에서 시작하지 못한 Agent",
    surface: "launching",
    conversation: () => conversation({ launchFailure: "Provider 'codex' is disabled" }),
  },
  "draft-providers": {
    label: "새 Agent (provider 둘)",
    surface: "draft",
    conversation: () => conversation({ otherProviders: [CLAUDE_AGENT] }),
  },
  "acp-session-only": {
    label: "세션 전용 ACP 컨트롤",
    surface: "agent",
    conversation: () =>
      conversation({
        agent: {
          provider: "copilot",
          model: "copilot-auto",
          modeId: "agent",
          thinkingOptionId: "medium",
          supportsNativeSettings: false,
          modes: [
            { id: "agent", label: "Agent" },
            { id: "plan", label: "Plan" },
          ],
          models: [
            {
              id: "copilot-auto",
              label: "Copilot Auto",
              isDefault: true,
              defaultThinkingOptionId: "medium",
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
            },
            { id: "copilot-fast", label: "Copilot Fast" },
          ],
        },
        controls: [{ type: "toggle", key: "auto_accept", label: "Auto Accept" }],
        options: { auto_accept: false },
        rows: timeline([shortTurn("ACP 세션 설정을 확인해 주세요.")]),
      }),
  },
  file: { label: "파일 패널", surface: "file", conversation: () => conversation({}) },
  files: { label: "탐색기 패널", surface: "files", conversation: () => conversation({}) },
  settings: {
    label: "설정 > 화면과 입력",
    surface: "settings",
    conversation: () => conversation({}),
  },
  "pane-error": { label: "패널 오류", surface: "pane-error", conversation: () => conversation({}) },
  "host-update-required": {
    label: "에이전트 프로세스 교체 필요",
    surface: "host-update-required",
    conversation: () => conversation({}),
  },
};

/** The state `?state=<name>` asks for, with its name; the long conversation without one. */
export function requestedFixtureState(search: string): [string, FixtureState] {
  const name = new URLSearchParams(search).get("state") ?? "conversation";
  const state = FIXTURE_STATES[name];
  return state ? [name, state] : ["conversation", LONG_CONVERSATION];
}

/** The fixture workspace's files, by path relative to `/fixture`. */
export const FIXTURE_FILES: Record<string, string> = {
  "sample.md": "# 원본 파일 화면\n\nDocument preview\n\nsample.md",
  "My Report.md": "# 보고서\n\n공백이 있는 파일 이름입니다.",
  "docs/한글 보고서.md": "# 한글 보고서\n\n알림 경로를 정리했습니다.",
  "docs/retries.md": "# 재시도\n\n요청은 최대 5번 다시 시도합니다.\n",
  "src/config.ts": "export const retries = 3;\nexport const timeoutMs = 10_000;\n",
  "src/keyboard.ts":
    "export function layoutFor(height: number) {\n  return height < 500 ? 'condensed' : 'full';\n}\n",
};
