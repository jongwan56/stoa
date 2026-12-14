// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../api";
import {
  type ConversationAgents,
  conversationAgents,
  conversationHistory,
  conversationView,
  EMPTY_CONVERSATION,
  hostConversationAgents,
  loadConversation,
  openConversation,
  receiveConversationEvent,
  reloadConversations,
} from "../conversation";
import { endVoice } from "../conversation-voice";
import type { ConversationAction } from "../generated/v3-http-api.schema";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { HostAgentsContext, hostAgentsState } from "../host-agents";
import { act } from "../test-support/act";
import { ConversationPanel } from "./conversation-panel";

const host: DaemonProjection = {
  id: "019a0000-0000-7000-8000-0000000000c1",
  name: "Mac Studio",
  revision: 0,
  status: "online",
};
const paneId = "019a0000-0000-7000-8000-0000000000d1";
/** The agent the conversations here run on, unless a test says otherwise. */
const codexAgent = { provider: "codex", effort: "low" };
/** The Host's Codex as the agent list offers it. */
const codexOffered = {
  provider: "codex",
  status: "ready",
  enabled: true,
  label: "Codex",
  models: [{ provider: "codex", id: "gpt-6", label: "GPT-6", isDefault: true }],
};

let cleanup: (() => void) | null = null;

/** The agent controls measure their toolbar; jsdom has no layout. */
class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  conversationView(host.id).set(EMPTY_CONVERSATION);
  conversationAgents(host.id).set({ status: "idle" });
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
  endVoice();
  cleanup?.();
  cleanup = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const screen = { workspaceId: "w1", tabId: "t1", paneId };

async function draw(
  options: {
    daemon?: DaemonProjection | (() => DaemonProjection);
    open?: boolean;
    layout?: "dock" | "sheet";
    knownPane?: (paneId: string) => boolean;
  } = {},
) {
  const onShowPane = vi.fn();
  const onClose = vi.fn();
  const onOpenHostSettings = vi.fn();
  const open = signal(options.open ?? true);
  const element = document.createElement("div");
  document.body.append(element);
  await act(() => {
    cleanup = mount(
      () => (
        <ConversationPanel
          layout={options.layout ?? "sheet"}
          daemon={options.daemon ?? host}
          open={open}
          onClose={onClose}
          onShowPane={onShowPane}
          onOpenHostSettings={onOpenHostSettings}
          screen={screen}
          knownPane={options.knownPane ?? ((id) => id === paneId)}
        />
      ),
      element,
    );
  });
  return { onShowPane, onClose, onOpenHostSettings, open };
}

const field = () => document.querySelector<HTMLTextAreaElement>("textarea") as HTMLTextAreaElement;
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) as HTMLButtonElement;

describe("ConversationPanel", () => {
  test("reads the conversation when it opens and draws each kind of entry", async () => {
    const conversation = vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [
        { id: "u1", role: "user", text: "araso 탭에 테스트도 돌려 라고 보내", atMs: 1 },
        { id: "a1", role: "activity", text: "araso 로그인 버그에 보냄", atMs: 2, paneId },
        { id: "a2", role: "assistant", text: "**보냈어요.**", atMs: 3 },
      ],
      running: false,
    });
    const { onShowPane } = await draw();
    expect(conversation).toHaveBeenCalledWith(host.id, { type: "read" });
    expect(document.querySelector('[data-role="user"]')?.textContent).toContain("테스트도 돌려");
    expect(document.querySelector('[data-role="assistant"] strong')?.textContent).toBe("보냈어요.");
    const activity = document.querySelector<HTMLButtonElement>('[data-role="activity"] button');
    activity?.click();
    expect(onShowPane).toHaveBeenCalledWith(paneId);
  });

  test("an answer's Pane link opens that Pane, and a Pane this screen does not know is plain text", async () => {
    const unknown = "019a0000-0000-7000-8000-0000000000d9";
    vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [
        {
          id: "a1",
          role: "assistant",
          text: `[araso 로그인 버그](stoa-pane:${paneId})는 끝났고 [닫힌 패널](stoa-pane:${unknown})은 없어요.`,
          atMs: 1,
        },
      ],
      running: false,
    });
    const { onShowPane } = await draw();
    const answer = document.querySelector('[data-role="assistant"]') as HTMLElement;
    const links = answer.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("araso 로그인 버그");
    expect(answer.textContent).toContain("닫힌 패널은 없어요");
    links[0]?.click();
    expect(onShowPane).toHaveBeenCalledWith(paneId);
  });

  test("waits to read until it is open", async () => {
    const conversation = vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [],
      running: false,
      agent: codexAgent,
      agents: [codexOffered],
    });
    const { open } = await draw({ open: false });
    expect(document.querySelector(".animate-spin")).toBeNull();
    expect(conversation).not.toHaveBeenCalled();
    await act(() => open.set(true));
    // The conversation, and the agents it can run on.
    expect(conversation.mock.calls.map(([, action]) => action.type).sort()).toEqual([
      "agents",
      "read",
    ]);
    expect(document.body.textContent).toContain("이 Host의 패널들에 대해 묻거나");
  });

  test("sends with a hardware Enter, then shows the stop action while the companion answers", async () => {
    const conversation = vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [],
      running: false,
      agent: codexAgent,
      agents: [codexOffered],
    });
    await draw();
    await act(() => {
      field().value = "뭐 끝났어?";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("보내기").disabled).toBe(false);
    await act(() => {
      field().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }),
      );
    });
    // What this screen shows goes with the message, so "this" names something.
    // A conversation's first message carries the agent it runs on: here the one it inherited.
    expect(conversation).toHaveBeenLastCalledWith(host.id, {
      type: "send",
      text: "뭐 끝났어?",
      view: screen,
      agent: codexAgent,
    });
    expect(field().value).toBe("");
    await act(() => receiveConversationEvent(host.id, { type: "running", running: true }));
    expect(document.querySelector('[role="status"][aria-label="답하는 중"]')).not.toBeNull();
    button("답변 멈추기").click();
    expect(conversation).toHaveBeenLastCalledWith(host.id, { type: "stop" });
  });

  test("an on-screen keyboard's Enter adds a line instead of sending", async () => {
    const conversation = vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [],
      running: false,
      agent: codexAgent,
      agents: [codexOffered],
    });
    await draw();
    await act(() => {
      field().value = "줄";
      field().dispatchEvent(new Event("input", { bubbles: true }));
      field().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "", bubbles: true }),
      );
    });
    expect(conversation.mock.calls.some(([, action]) => action.type === "send")).toBe(false);
  });

  test("shows a failed action inline and keeps the draft", async () => {
    vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      if (action.type === "send") throw new Error("Host가 대화를 지원하지 않습니다.");
      return { entries: [], running: false, agent: codexAgent, agents: [codexOffered] };
    });
    await draw();
    await act(() => {
      field().value = "안녕";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => button("보내기").click());
    expect(document.querySelector('[data-testid="conversation-error"]')?.textContent).toContain(
      "지원하지 않습니다",
    );
    expect(field().value).toBe("안녕");
  });

  test("starting anew keeps the conversation in the history, where it can be continued", async () => {
    const earlier = "019a0000-0000-7000-8000-0000000000e1";
    const current = "019a0000-0000-7000-8000-0000000000e2";
    const now = Date.now();
    const conversation = vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      const step = action as ConversationAction;
      if (step.type === "history")
        return {
          conversationId: current,
          entries: [],
          running: false,
          history: [
            { id: current, title: "지금 것", lastAtMs: now },
            { id: earlier, title: "어제 물어본 것", lastAtMs: now - 86_400_000 },
          ],
        };
      if (step.type === "open")
        return {
          conversationId: earlier,
          entries: [{ id: "u9", role: "user", text: "어제 물어본 것", atMs: now - 86_400_000 }],
          running: false,
        };
      return {
        conversationId: current,
        entries: [{ id: "u1", role: "user", text: "지금 것", atMs: now }],
        running: false,
      };
    });
    await draw();
    await act(() => button("새 대화").click());
    expect(conversation).toHaveBeenLastCalledWith(host.id, { type: "clear" });
    // The `cleared` event cannot name the new conversation; the reply does.
    await act(() => receiveConversationEvent(host.id, { type: "cleared" }));
    expect(conversationView(host.id).peek().conversationId).toBeNull();

    await act(() => button("대화 기록").click());
    const history = document.querySelector('[data-testid="conversation-history"]') as HTMLElement;
    expect(history.textContent).toContain("어제");
    expect(history.querySelector('[aria-current="true"]')?.textContent).toContain("지금 것");
    const row = Array.from(history.querySelectorAll("button")).find((item) =>
      item.textContent?.includes("어제 물어본 것"),
    ) as HTMLButtonElement;
    await act(() => row.click());
    expect(conversation).toHaveBeenLastCalledWith(host.id, {
      type: "open",
      conversationId: earlier,
    });
    // Back in the chat, continuing the earlier conversation.
    expect(document.querySelector('[data-testid="conversation-history"]')).toBeNull();
    expect(document.querySelector('[data-role="user"]')?.textContent).toContain("어제 물어본 것");
  });

  test("a failed open shows in the history, and a late list stays out", async () => {
    let answer: (value: Awaited<ReturnType<typeof api.conversation>>) => void = () => {};
    vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      const step = action as ConversationAction;
      if (step.type === "history")
        return new Promise((resolve) => {
          answer = resolve;
        });
      if (step.type === "open") throw new Error("그 대화가 기록에 없습니다.");
      return { entries: [], running: false, agent: codexAgent, agents: [codexOffered] };
    });
    await draw();
    await act(() => button("대화 기록").click());
    const stale = answer;
    // Closed and opened again before the first list came: that list does not fill the new one.
    await act(() => button("대화 기록").click());
    await act(() => button("대화 기록").click());
    await act(() =>
      stale({
        entries: [],
        running: false,
        history: [{ id: "old", title: "늦게 온 목록", lastAtMs: Date.now() }],
      }),
    );
    const history = () =>
      document.querySelector('[data-testid="conversation-history"]') as HTMLElement;
    expect(history().textContent).not.toContain("늦게 온 목록");
    await act(() =>
      answer({
        entries: [],
        running: false,
        history: [{ id: "kept", title: "남은 대화", lastAtMs: Date.now() }],
      }),
    );
    const row = Array.from(history().querySelectorAll("button")).find((item) =>
      item.textContent?.includes("남은 대화"),
    ) as HTMLButtonElement;
    await act(() => row.click());
    expect(history().textContent).toContain("그 대화가 기록에 없습니다.");
  });

  test("an offline Host disables the field", async () => {
    vi.spyOn(api, "conversation").mockResolvedValue({
      entries: [],
      running: false,
      agent: codexAgent,
    });
    await draw({ daemon: { ...host, status: "offline" } });
    expect(field().disabled).toBe(true);
    expect(field().placeholder).toBe("Host가 오프라인입니다");
  });
});

/** A stand-in for the browser's peer connection, enough for the negotiation the panel drives. */
class FakePeer {
  static last: FakePeer | null = null;
  connectionState: RTCPeerConnectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  channels: string[] = [];
  closed = false;
  constructor() {
    FakePeer.last = this;
  }
  addTrack() {}
  createDataChannel(label: string) {
    this.channels.push(label);
    return {};
  }
  async createOffer() {
    return { type: "offer" as const, sdp: "v=0 offer" };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
  }
  close() {
    this.closed = true;
  }
  connect() {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  }
}

describe("ConversationPanel voice", () => {
  let track: { enabled: boolean; stop: ReturnType<typeof vi.fn> };
  let sessionId: string | null;

  beforeEach(() => {
    FakePeer.last = null;
    sessionId = null;
    track = { enabled: true, stop: vi.fn() };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    vi.stubGlobal("RTCPeerConnection", FakePeer);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Answers like a Host: the offer's session gets the voice service's answer. */
  function answeringHost(refuse?: string) {
    return vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      const step = action as ConversationAction;
      if (step.type === "voiceStart") {
        if (refuse) throw new Error(refuse);
        sessionId = step.sessionId;
        return {
          entries: [],
          running: false,
          voice: { sessionId: step.sessionId, answer: "v=0 answer" },
          agent: codexAgent,
        };
      }
      return { entries: [], running: false, agent: codexAgent, agents: [codexOffered] };
    });
  }

  test("starts voice with this device's offer, applies the answer and ends it", async () => {
    const conversation = answeringHost();
    await draw();
    await act(() => button("음성으로 대화").click());
    const peer = FakePeer.last as FakePeer;
    expect(peer.channels).toEqual(["oai-events"]);
    expect(conversation).toHaveBeenCalledWith(host.id, {
      type: "voiceStart",
      sessionId,
      sdp: "v=0 offer",
      view: screen,
      agent: codexAgent,
    });
    expect(peer.remoteDescription).toEqual({ type: "answer", sdp: "v=0 answer" });
    const bar = () => document.querySelector('[data-testid="conversation-voice-bar"]');
    expect(bar()?.textContent).toContain("음성 연결 중");
    expect(button("음성으로 대화")).toBeNull();

    await act(() => peer.connect());
    expect(bar()?.textContent).toContain("음성 대화 중");
    await act(() => button("마이크 끄기").click());
    expect(track.enabled).toBe(false);
    expect(bar()?.textContent).toContain("마이크 꺼짐");

    await act(() => button("음성 대화 끝내기").click());
    expect(conversation).toHaveBeenLastCalledWith(host.id, { type: "voiceStop", sessionId }, false);
    expect(track.stop).toHaveBeenCalled();
    expect(peer.closed).toBe(true);
    expect(bar()).toBeNull();
    expect(button("음성으로 대화")).not.toBeNull();
  });

  test("another device taking the voice ends it here without stopping it there", async () => {
    const conversation = answeringHost();
    await draw();
    await act(() => button("음성으로 대화").click());
    const peer = FakePeer.last as FakePeer;
    await act(() => peer.connect());
    await act(() =>
      receiveConversationEvent(host.id, { type: "voice", voice: { sessionId: "elsewhere" } }),
    );
    expect(track.stop).toHaveBeenCalled();
    expect(peer.closed).toBe(true);
    expect(conversation).not.toHaveBeenCalledWith(
      host.id,
      expect.objectContaining({ type: "voiceStop" }),
      expect.anything(),
    );
    expect(
      document.querySelector('[data-testid="conversation-voice-elsewhere"]')?.textContent,
    ).toContain("다른 기기에서 음성 대화 중");
  });

  test("a Host without voice refuses inline and releases the microphone", async () => {
    answeringHost("이 Host는 음성 대화를 지원하지 않습니다. Host를 업데이트해 주세요.");
    await draw();
    await act(() => button("음성으로 대화").click());
    expect(
      document.querySelector('[data-testid="conversation-voice-error"]')?.textContent,
    ).toContain("음성 대화를 지원하지 않습니다");
    expect(track.stop).toHaveBeenCalled();
    expect(document.querySelector('[data-testid="conversation-voice-bar"]')).toBeNull();
  });
});

describe("ConversationPanel agent", () => {
  const codex = {
    provider: "codex",
    status: "ready",
    enabled: true,
    label: "Codex",
    models: [{ provider: "codex", id: "gpt-6", label: "GPT-6", isDefault: true }],
  };
  const reply = (agent: { provider: string } | undefined, agents: unknown[]) =>
    vi.spyOn(api, "conversation").mockImplementation(async (_id, action) =>
      action.type === "agents"
        ? { entries: [], running: false, agents }
        : {
            entries: [{ id: "u1", role: "user", text: "안녕", atMs: 1 }],
            running: false,
            ...(agent ? { agent } : {}),
          },
    );

  test("offers voice only in a Codex conversation, whose input is only a chat field", async () => {
    reply({ provider: "codex" }, [codex]);
    await draw();
    await act(() => Promise.resolve());
    expect(button("음성으로 대화")).not.toBeNull();
    // A conversation under way keeps its agent, so nothing offers to change it.
    expect(document.querySelector('[data-testid="conversation-agent-controls"]')).toBeNull();
    cleanup?.();
    vi.restoreAllMocks();
    conversationView(host.id).set(EMPTY_CONVERSATION);
    reply({ provider: "claude" }, [codex, { ...codex, provider: "claude", label: "Claude" }]);
    await draw();
    await act(() => Promise.resolve());
    expect(button("음성으로 대화")).toBeNull();
  });

  test("a first conversation starts as a new Agent Pane would and its first message takes that agent", async () => {
    const claude = { ...codex, provider: "claude", label: "Claude" };
    // The Host as it is: empty until the first message, which fixes the agent it carries.
    let hosted: Awaited<ReturnType<typeof api.conversation>> = { entries: [], running: false };
    const conversation = vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      if (action.type === "agents") return { entries: [], running: false, agents: [claude, codex] };
      if (action.type === "send")
        hosted = {
          entries: [{ id: "u1", role: "user", text: action.text, atMs: 1 }],
          running: true,
          ...(action.agent ? { agent: action.agent } : {}),
        };
      return hosted;
    });
    // The agent last chosen for a new Pane, here Codex, comes before the Host's first.
    window.localStorage.setItem("stoa.pane.recent-agent", "codex");
    await draw();
    await act(() => Promise.resolve());
    expect(button("음성으로 대화")).not.toBeNull();
    const controls = () =>
      document.querySelector<HTMLButtonElement>(
        '[data-testid="conversation-agent-controls"] [data-testid="combined-model-selector"]',
      );
    expect(controls()?.disabled).toBe(false);
    await act(() => {
      field().value = "안녕";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => button("보내기").click());
    const sent = conversation.mock.calls.map(([, action]) => action);
    expect(sent.filter((action) => action.type === "send")).toEqual([
      { type: "send", text: "안녕", view: screen, agent: { provider: "codex" } },
    ]);
    // From then the conversation keeps it, so the choice leaves with the empty chat.
    await act(() =>
      receiveConversationEvent(host.id, {
        type: "entry",
        entry: { id: "u1", role: "user", text: "안녕", atMs: 1 },
      }),
    );
    expect(controls()).toBeNull();
    window.localStorage.clear();
  });

  /** A Host whose conversation is `hosted` until a message from this device starts it. */
  function hostWith(
    agents: unknown[],
    initial: Awaited<ReturnType<typeof api.conversation>>,
    failSends = 0,
  ) {
    let hosted = initial;
    let failing = failSends;
    const conversation = vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
      if (action.type === "agents") return { entries: [], running: false, agents };
      if (action.type === "send") {
        if (failing-- > 0) throw new Error("서버에 연결할 수 없습니다.");
        hosted = {
          entries: [{ id: "u1", role: "user", text: action.text, atMs: 1 }],
          running: true,
          ...(action.agent ? { agent: action.agent } : {}),
        };
      }
      return hosted;
    });
    return {
      conversation,
      startElsewhere(next: Awaited<ReturnType<typeof api.conversation>>) {
        hosted = next;
      },
    };
  }
  const claudeEntry = {
    provider: "claude",
    status: "ready",
    enabled: true,
    label: "Claude",
    models: [{ provider: "claude", id: "haiku", label: "Haiku", isDefault: true }],
  };
  const typeAndSend = async (text: string) => {
    await act(() => {
      field().value = text;
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => button("보내기").click());
  };
  const sends = (conversation: ReturnType<typeof hostWith>["conversation"]) =>
    conversation.mock.calls.map(([, action]) => action).filter((a) => a.type === "send");

  test("a device that sees another start the conversation learns the agent it fixed", async () => {
    const hostState = hostWith([codex, claudeEntry], { entries: [], running: false });
    await draw();
    await act(() => Promise.resolve());
    const claude = { provider: "claude", model: "haiku" };
    const entry = { id: "u1", role: "user" as const, text: "다른 기기", atMs: 1 };
    hostState.startElsewhere({ entries: [entry], running: true, agent: claude });
    // The first entry carries the agent it fixed; no read is needed to learn it.
    const reads = hostState.conversation.mock.calls.length;
    await act(() => receiveConversationEvent(host.id, { type: "entry", entry, agent: claude }));
    expect(hostState.conversation.mock.calls.length).toBe(reads);
    expect(conversationView(host.id).peek().agent).toEqual(claude);
    expect(button("음성으로 대화")).toBeNull();
    receiveConversationEvent(host.id, { type: "running", running: false });
    await typeAndSend("이어서");
    // The begun conversation's message names no agent: the Host keeps its own.
    expect(sends(hostState.conversation).at(-1)).toEqual({
      type: "send",
      text: "이어서",
      view: screen,
    });
  });

  test("an inherited agent the Host no longer offers gives way to one it does", async () => {
    const hostState = hostWith([claudeEntry], {
      entries: [],
      running: false,
      agent: { provider: "codex", effort: "low" },
    });
    await draw();
    await act(() => Promise.resolve());
    expect(button("음성으로 대화")).toBeNull();
    await typeAndSend("안녕");
    expect(sends(hostState.conversation)).toEqual([
      { type: "send", text: "안녕", view: screen, agent: { provider: "claude" } },
    ]);
  });

  test("a pick stays through a send that fails", async () => {
    const hostState = hostWith([claudeEntry, codex], { entries: [], running: false }, 1);
    window.localStorage.setItem("stoa.pane.recent-agent", "codex");
    await draw();
    await act(() => Promise.resolve());
    document.querySelector<HTMLButtonElement>('[data-testid="combined-model-selector"]')?.click();
    await act(() => Promise.resolve());
    document.querySelector<HTMLElement>('[data-testid="model-provider-claude"]')?.click();
    await act(() => Promise.resolve());
    document.querySelector<HTMLElement>('[data-testid="model-row-claude-haiku"]')?.click();
    await act(() => Promise.resolve());
    await typeAndSend("안녕");
    expect(document.querySelector('[data-testid="conversation-error"]')).not.toBeNull();
    await act(() => button("보내기").click());
    const tried = sends(hostState.conversation).map((action) =>
      action.type === "send" ? action.agent?.provider : null,
    );
    expect(tried).toEqual(["claude", "claude"]);
    window.localStorage.clear();
  });

  test("a first message waits for the Host's agents, and says why", async () => {
    let answerAgents!: (agents: unknown[]) => void;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) =>
      action.type === "agents"
        ? new Promise((resolve) => {
            answerAgents = (agents) => resolve({ entries: [], running: false, agents });
          })
        : Promise.resolve({ entries: [], running: false, agent: codexAgent }),
    );
    await draw();
    await act(() => {
      field().value = "안녕";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field().placeholder).toContain("에이전트 목록을 읽는 중");
    expect(button("보내기").disabled).toBe(true);
    expect(button("음성으로 대화").disabled).toBe(true);
    await act(() => answerAgents([codexOffered]));
    expect(button("보내기").disabled).toBe(false);
  });

  test("a read begun before the conversation is started anew does not bring it back", async () => {
    let answerRead!: () => void;
    const earlier = { id: "u1", role: "user" as const, text: "예전 대화", atMs: 1 };
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read" && reads++ > 0)
        // A read of the earlier conversation, held until after it was started anew.
        return new Promise((resolve) => {
          answerRead = () => resolve({ conversationId: "c1", entries: [earlier], running: false });
        });
      return Promise.resolve({ conversationId: "c1", entries: [earlier], running: false });
    });
    await draw();
    await act(() => Promise.resolve());
    void loadConversation(host.id);
    await act(() => receiveConversationEvent(host.id, { type: "cleared" }));
    await act(() => answerRead());
    expect(conversationView(host.id).peek().entries).toEqual([]);
  });

  test("a read that answers after newer pushed changes keeps them and adds what it missed", async () => {
    let answerRead!: () => void;
    const missed = { id: "u1", role: "user" as const, text: "끊긴 동안", atMs: 1 };
    const reply = { id: "a1", role: "assistant" as const, text: "답", atMs: 2 };
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read" && reads++ > 0)
        // A reconnect's read, which saw the turn still running.
        return new Promise((resolve) => {
          answerRead = () =>
            resolve({ conversationId: "c1", entries: [missed], running: true, agent: codexAgent });
        });
      return Promise.resolve({ conversationId: "c1", entries: [], running: false });
    });
    await draw();
    await act(() => Promise.resolve());
    void loadConversation(host.id);
    await act(() => receiveConversationEvent(host.id, { type: "entry", entry: reply }));
    await act(() => receiveConversationEvent(host.id, { type: "running", running: false }));
    await act(() => answerRead());
    const view = conversationView(host.id).peek();
    expect(view.entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
    expect(view.running).toBe(false);
  });

  test("nothing is sent before the conversation is read", async () => {
    let answerRead!: () => void;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read")
        return new Promise((resolve) => {
          answerRead = () => resolve({ conversationId: "c1", entries: [], running: false });
        });
      return Promise.resolve({ entries: [], running: false });
    });
    await draw();
    await act(() => {
      field().value = "안녕";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field().placeholder).toContain("대화를 읽는 중");
    expect(button("보내기").disabled).toBe(true);
    await act(() => answerRead());
    expect(button("보내기").disabled).toBe(false);
  });

  test("a page's first read that answers after pushes keeps them, and a cached entry gives way to the read", async () => {
    let answerRead!: () => void;
    const question = { id: "u1", role: "user" as const, text: "질문", atMs: 1 };
    const answer = { id: "a1", role: "assistant" as const, text: "답", atMs: 2 };
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read")
        return new Promise((resolve) => {
          // Older than what is pushed meanwhile: the turn was still running.
          answerRead = () =>
            resolve({
              conversationId: "c1",
              entries: [question],
              running: true,
              agent: codexAgent,
            });
        });
      return Promise.resolve({ entries: [], running: false });
    });
    // What this page had cached of the question was cut short.
    conversationView(host.id).set({
      ...EMPTY_CONVERSATION,
      entries: [{ ...question, text: "질" }],
    });
    await draw();
    await act(() => receiveConversationEvent(host.id, { type: "entry", entry: answer }));
    await act(() => receiveConversationEvent(host.id, { type: "running", running: false }));
    await act(() => answerRead());
    const view = conversationView(host.id).peek();
    expect(view.entries).toEqual([question, answer]);
    expect(view.running).toBe(false);
    expect(view.loaded).toBe(true);
  });

  test("a read that failed is tried again when the Host comes back", async () => {
    const shown = signal<DaemonProjection>(host);
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read" && reads++ === 0) return Promise.reject(new Error("연결 끊김"));
      return Promise.resolve({ conversationId: "c1", entries: [], running: false });
    });
    await draw({ daemon: shown });
    await act(() => Promise.resolve());
    expect(field().placeholder).toContain("대화를 읽지 못했습니다");
    await act(() => shown.set({ ...host, status: "offline" }));
    await act(() => shown.set({ ...host, status: "online" }));
    await act(() => Promise.resolve());
    expect(conversationView(host.id).peek().loaded).toBe(true);
  });

  test("text typed while a message is on its way stays", async () => {
    let answerSend!: () => void;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "send")
        return new Promise((resolve) => {
          answerSend = () => resolve({ conversationId: "c1", entries: [], running: true });
        });
      return Promise.resolve({ conversationId: "c1", entries: [], running: false });
    });
    await draw();
    await act(() => Promise.resolve());
    await act(() => {
      field().value = "첫 메시지";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => button("보내기").click());
    await act(() => {
      field().value = "다음 메시지";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => answerSend());
    expect(field().value).toBe("다음 메시지");
  });

  test("a reply that left before the first entry keeps the agent that entry fixed", async () => {
    let answerRead!: () => void;
    const claude = { provider: "claude", model: "haiku" };
    const first = { id: "u1", role: "user" as const, text: "안녕", atMs: 1 };
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read" && reads++ > 0)
        return new Promise((resolve) => {
          // The empty conversation as it was, with the agent it inherited.
          answerRead = () =>
            resolve({ conversationId: "c1", entries: [], running: false, agent: codexAgent });
        });
      return Promise.resolve({
        conversationId: "c1",
        entries: [],
        running: false,
        agent: codexAgent,
      });
    });
    await draw();
    await act(() => Promise.resolve());
    void loadConversation(host.id);
    await act(() =>
      receiveConversationEvent(host.id, { type: "entry", entry: first, agent: claude }),
    );
    await act(() => answerRead());
    expect(conversationView(host.id).peek().agent).toEqual(claude);
    expect(conversationView(host.id).peek().entries).toEqual([first]);
  });

  test("a history list that answers after a new conversation began leaves the new one alone", async () => {
    let answerHistory!: () => void;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "history")
        return new Promise((resolve) => {
          answerHistory = () =>
            resolve({
              conversationId: "c-old",
              entries: [{ id: "o1", role: "user" as const, text: "예전", atMs: 1 }],
              running: false,
              agent: { provider: "claude" },
              history: [],
            });
        });
      return Promise.resolve({
        conversationId: "c-new",
        entries: [],
        running: false,
        agent: codexAgent,
      });
    });
    await draw();
    await act(() => Promise.resolve());
    const listing = conversationHistory(host.id);
    await act(() => receiveConversationEvent(host.id, { type: "cleared" }));
    await act(() => answerHistory());
    await listing;
    const view = conversationView(host.id).peek();
    expect(view.conversationId).not.toBe("c-old");
    expect(view.entries).toEqual([]);
  });

  test("opening an earlier conversation shows it, with sending held, even when its event comes first", async () => {
    const earlier = { id: "b1", role: "user" as const, text: "지난 대화", atMs: 1 };
    let answerOpen!: () => void;
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "read") reads += 1;
      if (action.type === "open")
        return new Promise((resolve) => {
          answerOpen = () =>
            resolve({ conversationId: "b", entries: [earlier], running: false, agent: codexAgent });
        });
      return Promise.resolve({
        conversationId: "a",
        entries: [],
        running: false,
        agent: codexAgent,
      });
    });
    await draw();
    await act(() => Promise.resolve());
    const readsBefore = reads;
    const opening = openConversation(host.id, "b");
    await act(() => receiveConversationEvent(host.id, { type: "opened", conversationId: "b" }));
    expect(conversationView(host.id).peek().pending).toBe(true);
    await act(() => answerOpen());
    await opening;
    const view = conversationView(host.id).peek();
    expect(view.conversationId).toBe("b");
    expect(view.entries).toEqual([earlier]);
    expect(view.pending).toBe(false);
    // Its own event does not read again.
    expect(reads).toBe(readsBefore);
  });

  test("an answer still being written stays through a reply that does not have it yet", async () => {
    const question = { id: "u1", role: "user" as const, text: "질문", atMs: 1 };
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      return Promise.resolve({
        conversationId: "c1",
        entries: [question],
        running: true,
        agent: codexAgent,
      });
    });
    await draw();
    await act(() => Promise.resolve());
    await act(() => receiveConversationEvent(host.id, { type: "delta", id: "a1", text: "앞부분" }));
    await act(() => conversationHistory(host.id));
    await act(() =>
      receiveConversationEvent(host.id, { type: "delta", id: "a1", text: " 뒷부분" }),
    );
    const entries = conversationView(host.id).peek().entries;
    expect(entries.map((entry) => entry.text)).toEqual(["질문", "앞부분 뒷부분"]);
  });

  test("an agent list that failed is read again when the device reconnects", async () => {
    let lists = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents") {
        lists += 1;
        return lists === 1
          ? Promise.reject(new Error("연결 끊김"))
          : Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      }
      return Promise.resolve({ conversationId: "c1", entries: [], running: false });
    });
    await draw();
    await act(() => Promise.resolve());
    expect(conversationAgents(host.id).peek().status).toBe("failed");
    await act(() => reloadConversations());
    await act(() => Promise.resolve());
    expect(conversationAgents(host.id).peek().status).toBe("ready");
  });

  test("an open whose reply fails shows what the Host has, and a read begun meanwhile does not undo it", async () => {
    const earlier = { id: "b1", role: "user" as const, text: "지난 대화", atMs: 1 };
    let answerStaleRead!: () => void;
    let host_current = "a";
    let reads = 0;
    vi.spyOn(api, "conversation").mockImplementation((_id, action) => {
      if (action.type === "agents")
        return Promise.resolve({ entries: [], running: false, agents: [codexOffered] });
      if (action.type === "open") {
        host_current = "b";
        return Promise.reject(new Error("응답 없음"));
      }
      if (action.type === "read" && reads++ === 1)
        // A read that reached the Host before the switch, answered late.
        return new Promise((resolve) => {
          answerStaleRead = () =>
            resolve({ conversationId: "a", entries: [], running: false, agent: codexAgent });
        });
      return Promise.resolve(
        host_current === "b"
          ? { conversationId: "b", entries: [earlier], running: false, agent: codexAgent }
          : { conversationId: "a", entries: [], running: false, agent: codexAgent },
      );
    });
    await draw();
    await act(() => Promise.resolve());
    const opening = openConversation(host.id, "b");
    void loadConversation(host.id);
    await act(() => opening);
    await act(() => answerStaleRead());
    const view = conversationView(host.id).peek();
    expect(view.conversationId).toBe("b");
    expect(view.entries).toEqual([earlier]);
    expect(view.pending).toBe(false);
  });

  test("opens the current Host settings and takes no message when neither agent is available", async () => {
    reply(undefined, []);
    const { onOpenHostSettings } = await draw();
    await act(() => Promise.resolve());
    const card = document.querySelector('[data-testid="conversation-no-agent"]');
    expect(card).not.toBeNull();
    const settings = card?.querySelector("button");
    expect(settings?.textContent?.trim()).toBe("Host 설정 열기");
    settings?.click();
    expect(onOpenHostSettings).toHaveBeenCalledWith(host.id);
    expect(field().disabled).toBe(true);
    expect(button("음성으로 대화")).toBeNull();
  });
});

describe("hostConversationAgents", () => {
  const entry = (provider: string) => ({ provider, status: "ready" as const, enabled: true });
  const inventory = (enabled: { codex: boolean; claude: boolean }) =>
    hostAgentsState({
      [host.id]: {
        agents: (["codex", "claude"] as const).map((id) => ({
          id,
          label: id,
          enabled: enabled[id],
          available: true,
          custom: false,
        })),
        titles: { enabled: false, agent: "codex", effort: "low" },
      },
    });

  test("keeps to the agents the Host has turned on, and reads again for one it lacks", async () => {
    conversationAgents(host.id).set({ status: "ready", entries: [entry("codex")] });
    const hosts = signal(inventory({ codex: true, claude: false }));
    const load = vi.fn(async (daemonId: string) => {
      conversationAgents(daemonId).set({
        status: "ready",
        entries: [entry("codex"), entry("claude")],
      });
    });
    let shown!: () => ConversationAgents;
    function Probe() {
      shown = hostConversationAgents(
        () => host.id,
        () => true,
        load,
      );
      return null;
    }
    const element = document.createElement("div");
    document.body.append(element);
    await act(() => {
      cleanup = mount(
        () => (
          <HostAgentsContext.Provider value={hosts}>
            <Probe />
          </HostAgentsContext.Provider>
        ),
        element,
      );
    });
    expect(load).not.toHaveBeenCalled();
    // Codex turned off and Claude turned on: Codex goes at once, and Claude's models are read.
    await act(() => hosts.set(inventory({ codex: false, claude: true })));
    expect(load).toHaveBeenCalledTimes(1);
    const now = shown();
    expect(now.status === "ready" && now.entries.map((agent) => agent.provider)).toEqual([
      "claude",
    ]);
  });

  test("a Host's change while a read is on its way is read once that read is in", async () => {
    conversationAgents(host.id).set({ status: "idle" });
    const hosts = signal(inventory({ codex: true, claude: false }));
    const answers: Array<() => void> = [];
    const load = vi.fn(
      (daemonId: string) =>
        new Promise<void>((resolve) => {
          // Each read answers with what the Host had when it was asked.
          const had = hosts.peek().inventories[daemonId]?.agents ?? [];
          conversationAgents(daemonId).set({ status: "loading" });
          answers.push(() => {
            conversationAgents(daemonId).set({
              status: "ready",
              entries: had.filter((agent) => agent.enabled).map((agent) => entry(agent.id)),
            });
            resolve();
          });
        }),
    );
    let shown!: () => ConversationAgents;
    function Probe() {
      shown = hostConversationAgents(
        () => host.id,
        () => true,
        load,
      );
      return null;
    }
    const element = document.createElement("div");
    document.body.append(element);
    await act(() => {
      cleanup = mount(
        () => (
          <HostAgentsContext.Provider value={hosts}>
            <Probe />
          </HostAgentsContext.Provider>
        ),
        element,
      );
    });
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => hosts.set(inventory({ codex: false, claude: true })));
    await act(() => answers[0]?.());
    // The first read had only Codex, which the Host has turned off: Claude's are read.
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => answers[1]?.());
    const now = shown();
    expect(now.status === "ready" && now.entries.map((agent) => agent.provider)).toEqual([
      "claude",
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
