/** This device's voice in the person's Stoa conversation. The microphone and the answer's audio
 * go between the device and the voice service over WebRTC; the Host's Codex only negotiates the
 * call, and what is said arrives as conversation entries. One voice session per device. */
import { type Accessor, effect, onCleanup, signal } from "@stoa/view";
import { api } from "./api";
import {
  asked,
  conversationSwitches,
  conversationView,
  onConversationVoice,
  reconcile,
} from "./conversation";
import type { ConversationAgent, ConversationView as Screen } from "./generated/v3-http-api.schema";
import { text } from "./i18n/text";
import { messageOf } from "./workspace-shell/error-message";

export interface LocalVoice {
  /** The Host whose conversation the voice is in. */
  daemonId: string | null;
  sessionId: string | null;
  /** `connecting` until the call connects, then `live`. */
  phase: "idle" | "connecting" | "live";
  muted: boolean;
  error: string | null;
}

const IDLE: LocalVoice = {
  daemonId: null,
  sessionId: null,
  phase: "idle",
  muted: false,
  error: null,
};

const state = signal<LocalVoice>(IDLE);
let media: MediaStream | null = null;
let peer: RTCPeerConnection | null = null;
let audio: HTMLAudioElement | null = null;
/** The screen this session last told its Host about. */
let toldScreen = "";
/** How long the screen must stay put before the Host hears of it. */
const SCREEN_SETTLE_MS = 300;

const screenKey = (screen: Screen | null | undefined) =>
  JSON.stringify([screen?.workspaceId ?? null, screen?.tabId ?? null, screen?.paneId ?? null]);

/** This device's voice session. */
export const localVoice: Accessor<LocalVoice> = state;

function release() {
  for (const track of media?.getTracks() ?? []) track.stop();
  media = null;
  if (peer) {
    peer.onconnectionstatechange = null;
    peer.ontrack = null;
    peer.close();
  }
  peer = null;
  if (audio) {
    audio.pause();
    audio.srcObject = null;
  }
  audio = null;
}

/** Ends the voice session here. `tellHost` also asks the Host to end it, unless it already has. */
function finish(error: string | null, tellHost: boolean, keepalive = false) {
  const { daemonId, sessionId } = state.peek();
  release();
  state.set({ ...IDLE, daemonId, error });
  if (tellHost && daemonId && sessionId)
    void api.conversation(daemonId, { type: "voiceStop", sessionId }, keepalive).catch(() => {});
}

/** Starts voice in the conversation on `daemonId`; a session on another device of the person
 * ends. Failures are shown as the voice's error. */
export async function startVoice(
  daemonId: string,
  screen?: Screen | null,
  agent?: ConversationAgent,
) {
  if (state.peek().phase !== "idle") return;
  const sessionId = crypto.randomUUID();
  // A call belongs to the conversation shown when it was asked for: if the person starts anew or
  // opens another while the microphone and the connection are set up, it ends instead.
  const when = asked(daemonId);
  const switchedAway = () => conversationSwitches(daemonId) !== when.switches;
  toldScreen = screenKey(screen);
  state.set({ ...IDLE, daemonId, sessionId, phase: "connecting" });
  const current = () => state.peek().sessionId === sessionId;
  let started = false;
  try {
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined")
      throw new Error(text("conversation.voice.errors.noMicrophone"));
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (!current()) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    media = stream;
    const connection = new RTCPeerConnection();
    peer = connection;
    const output = new Audio();
    output.autoplay = true;
    audio = output;
    connection.ontrack = (event) => {
      output.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void output.play().catch(() => {
        if (current()) finish(text("conversation.voice.errors.playbackBlocked"), true);
      });
    };
    connection.onconnectionstatechange = () => {
      if (!current()) return;
      if (connection.connectionState === "connected")
        state.update((voice) => ({ ...voice, phase: "live" }));
      if (connection.connectionState === "failed" || connection.connectionState === "disconnected")
        finish(text("conversation.voice.errors.disconnected"), true);
    };
    for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
    // The voice service's call needs its events channel in the offer; what it carries reaches
    // this device as conversation entries instead.
    connection.createDataChannel("oai-events");
    await connection.setLocalDescription(await connection.createOffer());
    if (!current()) return;
    if (switchedAway()) throw new Error(text("conversation.voice.errors.conversationChanged"));
    const reply = await api.conversation(daemonId, {
      type: "voiceStart",
      sessionId,
      sdp: connection.localDescription?.sdp ?? "",
      ...(screen ? { view: screen } : {}),
      ...(agent ? { agent } : {}),
    });
    started = true;
    // The person started anew or opened another conversation meanwhile; this call belonged to the
    // one they left, so it ends instead of bringing that one back.
    if (!reconcile(daemonId, reply, when))
      throw new Error(text("conversation.voice.errors.conversationChanged"));
    // The Host ended this call while its answer was on its way.
    if (conversationView(daemonId).peek().voice?.sessionId !== sessionId)
      throw new Error(text("conversation.voice.errors.ended"));
    if (!current()) return;
    const answer = reply.voice?.sessionId === sessionId ? reply.voice.answer : undefined;
    if (!answer) throw new Error(text("conversation.voice.errors.noAnswer"));
    await connection.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (reason) {
    if (current()) finish(messageOf(reason), started);
  }
}

/** While this device talks, tells the voice's Host what the screen shows whenever that settles on
 * something new, so "this" and "here" follow the person. `current` is the screen and its Host. An
 * older Host refuses; the voice goes on without it. */
export function followVoiceScreen(current: Accessor<{ daemonId: string; screen: Screen } | null>) {
  effect(() => {
    const voice = localVoice();
    const shown = current();
    if (voice.phase !== "live" || !voice.sessionId || !voice.daemonId) return;
    if (!shown || shown.daemonId !== voice.daemonId) return;
    const key = screenKey(shown.screen);
    if (key === toldScreen) return;
    const { daemonId, sessionId } = voice;
    const timer = setTimeout(() => {
      if (state.peek().sessionId !== sessionId) return;
      toldScreen = key;
      void api
        .conversation(daemonId, { type: "view", sessionId, view: shown.screen })
        .catch(() => {});
    }, SCREEN_SETTLE_MS);
    onCleanup(() => clearTimeout(timer));
  });
}

/** Ends this device's voice session. */
export function endVoice() {
  if (state.peek().phase !== "idle") finish(null, true);
}

export function toggleMute() {
  const muted = !state.peek().muted;
  for (const track of media?.getAudioTracks() ?? []) track.enabled = !muted;
  state.update((voice) => ({ ...voice, muted }));
}

/** Forgets the last voice error. */
export function dismissVoiceError() {
  state.update((voice) => ({ ...voice, error: null }));
}

// The Host ended this session, or another device of the person took the conversation's voice.
onConversationVoice((daemonId, sessionId) => {
  const voice = state.peek();
  // A starting session is settled by the reply to its own `voiceStart`.
  if (voice.phase !== "live" || voice.daemonId !== daemonId) return;
  if (sessionId !== voice.sessionId) finish(null, false);
});

if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => {
    if (state.peek().phase !== "idle") finish(null, true, true);
  });
