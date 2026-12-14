import type { ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";
import { type Child, computed, signal, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import {
  applyConversationState,
  conversationAgents,
  conversationView,
  EMPTY_CONVERSATION,
  receiveConversationEvent,
} from "../conversation";
import type {
  ConversationAction,
  ConversationAgent,
  ConversationState,
  ConversationSummary,
} from "../generated/v3-http-api.schema";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { hostSettingsPath } from "../settings-route";
import { ConversationPanel } from "./conversation-panel";

type ConversationMode =
  | "default"
  | "running"
  | "empty"
  | "offline"
  | "error"
  | "claude"
  | "noAgent"
  | "choose";
const MODES: ConversationMode[] = [
  "default",
  "running",
  "empty",
  "offline",
  "error",
  "claude",
  "noAgent",
  "choose",
];
type Layout = "dock" | "sheet";

const HOST_ID = "00000000-0000-7000-8000-000000000801";
const LIVE_PANE_ID = "00000000-0000-7000-8000-000000000810";
const CLOSED_PANE_ID = "00000000-0000-7000-8000-000000000819";

const CODEX: ConversationAgent = { provider: "codex", effort: "low" };
const CLAUDE: ConversationAgent = { provider: "claude", model: "haiku", effort: "low" };
const efforts = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
/** The agents the fixture Host lists for its own features, as an Agent Pane's catalog has them. */
export const FIXTURE_AGENTS: ProviderSnapshotEntry[] = [
  {
    provider: "claude",
    status: "ready",
    enabled: true,
    label: "Claude",
    models: [
      {
        provider: "claude",
        id: "default",
        label: "Default",
        isDefault: true,
        thinkingOptions: efforts("low", "medium", "high", "xhigh", "max"),
        defaultThinkingOptionId: "high",
      },
      {
        provider: "claude",
        id: "sonnet",
        label: "Sonnet",
        thinkingOptions: efforts("low", "medium", "high", "max"),
      },
      {
        provider: "claude",
        id: "haiku",
        label: "Haiku",
        thinkingOptions: efforts("low", "medium", "high"),
      },
    ],
  },
  {
    provider: "codex",
    status: "ready",
    enabled: true,
    label: "Codex",
    models: [
      {
        provider: "codex",
        id: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        isDefault: true,
        thinkingOptions: efforts("low", "medium", "high", "xhigh"),
        defaultThinkingOptionId: "medium",
      },
      {
        provider: "codex",
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        thinkingOptions: efforts("minimal", "low", "medium", "high"),
      },
    ],
  },
];

const NOW = Date.now();
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;
const CURRENT_ID = "00000000-0000-7000-8000-000000000820";
const EARLIER_ID = "00000000-0000-7000-8000-000000000821";

const SAMPLE_STATE: ConversationState = {
  conversationId: CURRENT_ID,
  entries: [
    {
      id: "u-1",
      role: "user",
      text: "지금 열려 있는 사이드바 개선 패널 상태 확인하고 테스트 돌려 달라고 전해 줘.",
      atMs: minutesAgo(12),
    },
    {
      id: "act-1",
      role: "activity",
      text: "사이드바 개선에 메시지 전달",
      atMs: minutesAgo(12),
      paneId: LIVE_PANE_ID,
    },
    {
      id: "a-1",
      role: "assistant",
      text: `[사이드바 개선](stoa-pane:${LIVE_PANE_ID})에 테스트 실행 요청을 보냈습니다.\n\n- 예전 [닫힌 패널](stoa-pane:${CLOSED_PANE_ID})은 이미 정리되어 일반 글자로 남깁니다.\n- 결과가 돌아오면 바로 이어서 알려드릴게요.`,
      atMs: minutesAgo(11),
    },
  ],
  running: false,
};

const EARLIER_STATE: ConversationState = {
  conversationId: EARLIER_ID,
  entries: [
    {
      id: "e-1",
      role: "user",
      text: "어제 열어 둔 Codex 패널들 중에 아직 도는 거 있어?",
      atMs: minutesAgo(26 * 60),
    },
    {
      id: "e-2",
      role: "assistant",
      text: `[사이드바 개선](stoa-pane:${LIVE_PANE_ID})만 실행 중이고 나머지는 끝났어요.`,
      atMs: minutesAgo(26 * 60 - 1),
    },
  ],
  running: false,
};

const HISTORY: ConversationSummary[] = [
  {
    id: CURRENT_ID,
    title: "지금 열려 있는 사이드바 개선 패널 상태 확인하고 테스트 돌려 달라고 전해 줘.",
    lastAtMs: minutesAgo(11),
  },
  {
    id: EARLIER_ID,
    title: "어제 열어 둔 Codex 패널들 중에 아직 도는 거 있어?",
    lastAtMs: minutesAgo(26 * 60 - 1),
  },
  {
    id: "00000000-0000-7000-8000-000000000822",
    title: "릴리스 패널에 배포 끝났는지 물어봐 줘",
    lastAtMs: minutesAgo(6 * 24 * 60),
  },
];

function initialLayout(): Layout {
  return new URLSearchParams(window.location.search).get("layout") === "sheet" ? "sheet" : "dock";
}

function initialMode(): ConversationMode {
  const value = new URLSearchParams(window.location.search).get("conversationFixtures");
  return MODES.find((mode) => mode === value) ?? "default";
}

function seedAgents(mode: ConversationMode) {
  conversationAgents(HOST_ID).set({
    status: "ready",
    entries: mode === "noAgent" ? [] : FIXTURE_AGENTS,
  });
}

function seedConversation(mode: ConversationMode) {
  seedAgents(mode);
  // `choose` is a person's first conversation, which inherits no agent.
  if (mode === "empty" || mode === "noAgent" || mode === "choose") {
    applyConversationState(HOST_ID, {
      conversationId: null,
      entries: [],
      running: false,
      ...(mode === "empty" ? { agent: CODEX } : {}),
    });
    return;
  }
  if (mode === "claude") {
    applyConversationState(HOST_ID, { ...SAMPLE_STATE, agent: CLAUDE });
    return;
  }
  if (mode === "running") {
    applyConversationState(HOST_ID, {
      entries: [
        ...SAMPLE_STATE.entries.slice(0, 2),
        {
          id: "u-2",
          role: "user",
          text: "실패한 테스트가 있으면 요약해 줘.",
          atMs: minutesAgo(1),
        },
      ],
      running: true,
      agent: CODEX,
    });
    return;
  }
  applyConversationState(HOST_ID, { ...SAMPLE_STATE, agent: CODEX });
  if (mode === "error") {
    conversationView(HOST_ID).update((current) => ({
      ...current,
      error: "Host 응답 시간이 초과되었습니다.",
    }));
  }
}

export default function ConversationFixture(): Child {
  const mode = signal<ConversationMode>(initialMode());
  const layout = initialLayout();
  const open = signal(true);
  const shownPane = signal<string | null>(null);
  let nextSeq = 10;

  seedConversation(untrack(mode));

  const daemon = computed<DaemonProjection>(() => ({
    id: HOST_ID,
    name: "개발 Mac",
    revision: 1,
    status: mode() === "offline" ? "offline" : "online",
  }));

  const selectMode = (next: ConversationMode) => {
    mode.set(next);
    seedConversation(next);
    open.set(true);
  };

  const act = async (
    daemonId: string,
    action: Exclude<
      ConversationAction,
      {
        type: "read" | "voiceStart" | "voiceStop" | "view" | "history" | "open" | "agents";
      }
    >,
  ): Promise<boolean> => {
    if (action.type === "clear") {
      // A new conversation runs on the agent of the one before.
      const agent = conversationView(daemonId).peek().agent;
      conversationView(daemonId).set({ ...EMPTY_CONVERSATION, agent, loaded: true });
      return true;
    }
    if (action.type === "stop") {
      receiveConversationEvent(daemonId, { type: "running", running: false });
      return true;
    }
    if (action.type === "send") {
      // The first message fixes the agent it chose, as the Host does.
      const { agent } = action;
      if (agent) conversationView(daemonId).update((current) => ({ ...current, agent }));
      const id = nextSeq++;
      receiveConversationEvent(daemonId, {
        type: "entry",
        entry: { id: `u-${id}`, role: "user", text: action.text, atMs: Date.now() },
      });
      receiveConversationEvent(daemonId, {
        type: "entry",
        entry: {
          id: `a-${id}`,
          role: "assistant",
          text: `[사이드바 개선](stoa-pane:${LIVE_PANE_ID}) 기준으로 "${action.text}" 요청을 확인했습니다.`,
          atMs: Date.now(),
        },
      });
      return true;
    }
    return true;
  };

  const openEarlier = async (daemonId: string, conversationId: string) => {
    applyConversationState(
      daemonId,
      conversationId === EARLIER_ID
        ? { ...EARLIER_STATE, agent: CLAUDE }
        : { ...SAMPLE_STATE, conversationId, agent: CODEX },
    );
    return true;
  };

  const panel = () => (
    <ConversationPanel
      layout={layout}
      daemon={daemon}
      open={open}
      onClose={() => shownPane.set("비서 닫기 요청")}
      onShowPane={(paneId) => shownPane.set(paneId)}
      onOpenHostSettings={(hostId) => shownPane.set(hostSettingsPath(hostId))}
      knownPane={(paneId) => paneId === LIVE_PANE_ID}
      screen={{
        workspaceId: "00000000-0000-7000-8000-000000000802",
        tabId: "00000000-0000-7000-8000-000000000803",
        paneId: LIVE_PANE_ID,
      }}
      act={act}
      history={async () => HISTORY}
      openEarlier={openEarlier}
      loadAgents={async (daemonId) => {
        if (daemonId === HOST_ID) seedAgents(untrack(mode));
      }}
    />
  );

  return (
    <main class="flex h-dvh flex-col bg-background text-foreground">
      <header class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div class="flex flex-wrap items-center gap-3">
          <h1 class="text-control font-semibold">Stoa Conversation Fixture</h1>
          <span class="text-meta text-muted-foreground">
            {() =>
              shownPane() ? `선택한 패널: ${shownPane()}` : "패널 링크와 대화 동작을 확인합니다."
            }
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          {MODES.map((item) => (
            <Button
              variant={() => (mode() === item ? "default" : "outline")}
              size="sm"
              onClick={() => selectMode(item)}
            >
              {item}
            </Button>
          ))}
        </div>
      </header>
      <div class="flex min-h-0 flex-1 justify-center p-4">
        {layout === "dock" ? (
          <div class="flex h-full w-full max-w-[440px] flex-col">{panel()}</div>
        ) : (
          <div class="flex h-full w-full max-w-[440px] flex-col overflow-hidden rounded-xl border shadow-layer-pane">
            {panel()}
          </div>
        )}
      </div>
    </main>
  );
}
