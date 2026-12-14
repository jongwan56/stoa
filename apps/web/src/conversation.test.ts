import { describe, expect, it } from "vitest";
import {
  applyConversationEvent,
  type ConversationView,
  conversationFromState,
  EMPTY_CONVERSATION,
} from "./conversation";

const user = { id: "u1", role: "user" as const, text: "뭐 돌고 있어?", atMs: 1 };
const loaded: ConversationView = conversationFromState({ entries: [user], running: false });

describe("applyConversationEvent", () => {
  it("adds an entry and replaces one with the same id", () => {
    const added = applyConversationEvent(loaded, {
      type: "entry",
      entry: { id: "a1", role: "assistant", text: "araso", atMs: 2 },
    });
    expect(added.entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
    const replaced = applyConversationEvent(added, {
      type: "entry",
      entry: { id: "a1", role: "assistant", text: "araso 탭이 작업 중이에요.", atMs: 2 },
    });
    expect(replaced.entries.map((entry) => entry.text)).toEqual([
      "뭐 돌고 있어?",
      "araso 탭이 작업 중이에요.",
    ]);
  });

  it("appends deltas to an assistant entry, starting one when it is new", () => {
    const started = applyConversationEvent(loaded, { type: "delta", id: "a1", text: "araso " });
    expect(started.entries.at(-1)).toMatchObject({ id: "a1", role: "assistant", text: "araso " });
    const more = applyConversationEvent(started, { type: "delta", id: "a1", text: "탭" });
    expect(more.entries.at(-1)?.text).toBe("araso 탭");
    expect(more.entries).toHaveLength(2);
  });

  it("tracks running, clears a shown error when an answer starts, and keeps it after", () => {
    const failed = applyConversationEvent(loaded, { type: "error", message: "Codex가 없습니다." });
    expect(failed.error).toBe("Codex가 없습니다.");
    expect(applyConversationEvent(failed, { type: "running", running: false }).error).toBe(
      "Codex가 없습니다.",
    );
    const running = applyConversationEvent(failed, { type: "running", running: true });
    expect(running).toMatchObject({ running: true, error: null });
  });

  it("forgets everything on cleared and ignores showPane", () => {
    const running = applyConversationEvent(
      { ...loaded, voice: { sessionId: "v1" } },
      { type: "running", running: true },
    );
    // Starting anew ends the voice too.
    expect(applyConversationEvent(running, { type: "cleared" })).toMatchObject({
      entries: [],
      running: false,
      voice: null,
      error: null,
      loaded: true,
    });
    expect(applyConversationEvent(loaded, { type: "showPane", paneId: "p1" })).toBe(loaded);
  });

  it("starts empty and unread", () => {
    expect(EMPTY_CONVERSATION).toMatchObject({
      entries: [],
      loaded: false,
      running: false,
      voice: null,
    });
  });

  it("follows the voice session the Host holds, never keeping its answer", () => {
    const read = conversationFromState({
      entries: [{ ...user, spoken: true }],
      running: false,
      voice: { sessionId: "s1", answer: "v=0" },
    });
    expect(read.voice).toEqual({ sessionId: "s1" });
    expect(read.entries[0]?.spoken).toBe(true);
    const moved = applyConversationEvent(read, { type: "voice", voice: { sessionId: "s2" } });
    expect(moved.voice).toEqual({ sessionId: "s2" });
    expect(applyConversationEvent(moved, { type: "voice", voice: null }).voice).toBeNull();
  });

  it("keeps a spoken entry spoken as it streams", () => {
    const spoken = applyConversationEvent(loaded, {
      type: "entry",
      entry: { id: "a1", role: "assistant", text: "보냈", atMs: 2, spoken: true },
    });
    const more = applyConversationEvent(spoken, { type: "delta", id: "a1", text: "어" });
    expect(more.entries.at(-1)).toMatchObject({ text: "보냈어", spoken: true });
  });
});
