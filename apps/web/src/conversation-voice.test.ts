// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { conversationView, receiveConversationEvent } from "./conversation";
import { endVoice, followVoiceScreen, localVoice, startVoice } from "./conversation-voice";
import type { ConversationAction, ConversationView } from "./generated/v3-http-api.schema";

const host = "019a0000-0000-7000-8000-0000000000c1";

class Peer {
  static last: Peer | null = null;
  connectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  ontrack: (() => void) | null = null;
  localDescription: { sdp: string } | null = null;
  constructor() {
    Peer.last = this;
  }
  addTrack() {}
  createDataChannel() {}
  async createOffer() {
    return { type: "offer", sdp: "v=0 offer" };
  }
  async setLocalDescription(description: { sdp: string }) {
    this.localDescription = description;
  }
  async setRemoteDescription() {}
  close() {}
  connect() {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  }
}

let cleanup: (() => void) | null = null;
let views: ConversationView[];

beforeEach(() => {
  views = [];
  const track = { enabled: true, stop: vi.fn() };
  vi.stubGlobal("RTCPeerConnection", Peer);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi
        .fn()
        .mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] }),
    },
  });
  vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
    const step = action as ConversationAction;
    if (step.type === "view") views.push(step.view);
    if (step.type === "voiceStart")
      return {
        entries: [],
        running: false,
        voice: { sessionId: step.sessionId, answer: "v=0 answer" },
      };
    return { entries: [], running: false };
  });
});

afterEach(() => {
  endVoice();
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the voice device tells its Host where it moved once the screen settles, only while live", async () => {
  const shown = signal<ConversationView>({ workspaceId: "w1", tabId: "t1", paneId: "p1" });
  const element = document.createElement("div");
  cleanup = mount(() => {
    followVoiceScreen(() => ({ daemonId: host, screen: shown() }));
    return null;
  }, element);

  await startVoice(host, shown.peek());
  // Not live yet: the start already carried this screen, and nothing else is sent.
  shown.set({ workspaceId: "w1", tabId: "t2", paneId: "p2" });
  await settle(350);
  expect(views).toEqual([]);

  Peer.last?.connect();
  await settle(350);
  expect(views).toEqual([{ workspaceId: "w1", tabId: "t2", paneId: "p2" }]);

  // Passing moves within the settle time send only where the screen stopped.
  shown.set({ workspaceId: "w1", tabId: "t1", paneId: "p1" });
  await settle(100);
  shown.set({ workspaceId: "w2", tabId: "t3", paneId: "p3" });
  await settle(350);
  expect(views).toHaveLength(2);
  expect(views[1]).toEqual({ workspaceId: "w2", tabId: "t3", paneId: "p3" });

  // The same screen again is not news.
  shown.set({ workspaceId: "w2", tabId: "t3", paneId: "p3" });
  await settle(350);
  expect(views).toHaveLength(2);

  // A screen on another Host is not this voice's to hear about.
  endVoice();
  shown.set({ workspaceId: "w1", tabId: "t1", paneId: "p1" });
  await settle(350);
  expect(views).toHaveLength(2);
});

test("a voice whose conversation was started anew while it connected ends instead of coming back", async () => {
  const earlier = { id: "e1", role: "user" as const, text: "예전 대화", atMs: 1 };
  const stops: string[] = [];
  vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
    const step = action as ConversationAction;
    if (step.type === "voiceStop") stops.push(step.sessionId);
    if (step.type === "voiceStart") {
      // The person starts a new conversation while the answer is on its way.
      receiveConversationEvent(host, { type: "cleared" });
      return {
        conversationId: "c-earlier",
        entries: [earlier],
        running: false,
        voice: { sessionId: step.sessionId, answer: "v=0 answer" },
      };
    }
    return { entries: [], running: false };
  });
  await startVoice(host);
  expect(conversationView(host).peek().entries).toEqual([]);
  expect(localVoice().phase).toBe("idle");
  expect(localVoice().error).toContain("대화가 바뀌어");
  expect(stops).toHaveLength(1);
});

test("a voice whose conversation was started anew while the microphone was set up never asks the Host", async () => {
  const starts: string[] = [];
  vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
    const step = action as ConversationAction;
    if (step.type === "voiceStart") starts.push(step.sessionId);
    return { entries: [], running: false };
  });
  let grant!: () => void;
  const track = { enabled: true, stop: vi.fn() };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(
        () =>
          new Promise((resolve) => {
            grant = () => resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
          }),
      ),
    },
  });
  const starting = startVoice(host);
  receiveConversationEvent(host, { type: "cleared" });
  grant();
  await starting;
  expect(starts).toEqual([]);
  expect(localVoice().phase).toBe("idle");
  expect(localVoice().error).toContain("대화가 바뀌어");
});

test("a voice start's reply keeps the answer and its end pushed while it was on its way", async () => {
  const question = { id: "u1", role: "user" as const, text: "질문", atMs: 1 };
  const answer = { id: "a1", role: "assistant" as const, text: "답", atMs: 2 };
  vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
    const step = action as ConversationAction;
    if (step.type === "voiceStart") {
      // The typed answer ends while the call is being set up.
      receiveConversationEvent(host, { type: "entry", entry: answer });
      receiveConversationEvent(host, { type: "running", running: false });
      return {
        conversationId: "c1",
        entries: [question],
        running: true,
        voice: { sessionId: step.sessionId, answer: "v=0 answer" },
      };
    }
    return { entries: [], running: false };
  });
  await startVoice(host);
  const view = conversationView(host).peek();
  expect(view.entries).toEqual([question, answer]);
  expect(view.running).toBe(false);
});

test("a voice the Host ends while its answer is on its way stops instead of connecting", async () => {
  vi.spyOn(api, "conversation").mockImplementation(async (_id, action) => {
    const step = action as ConversationAction;
    if (step.type === "voiceStart") {
      receiveConversationEvent(host, { type: "voice", voice: null });
      return {
        conversationId: "c1",
        entries: [],
        running: false,
        voice: { sessionId: step.sessionId, answer: "v=0 answer" },
      };
    }
    return { entries: [], running: false };
  });
  await startVoice(host);
  expect(localVoice().phase).toBe("idle");
  expect(localVoice().error).toContain("음성 연결이 끝났습니다");
});
