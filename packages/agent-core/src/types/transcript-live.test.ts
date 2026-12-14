/**
 * A conversation as it arrives: settled rows (`tail`) and the text or reasoning still streaming
 * (`head`), prompts the user sent before the Host echoed them, and a page of history replacing
 * what the Pane had drawn.
 */
import {
  appendSubmittedUserMessage,
  applyStreamEvent,
  createUserMessage,
  generateMessageId,
  handoffCreatedAgentUserMessageToStream,
  hydrateStreamState,
  isUnreconciledLocalUserMessage,
  removeSubmittedUserMessage,
  replaceWithCanonicalStream,
  type StreamItem,
  type TimelinePosition,
  upsertUserMessage,
  upsertUserMessageAcrossStream,
} from "@stoa/agent-core/transcript";
import { events, fixtureTime, rowIds, rows } from "@stoa/agent-core/transcript-fixtures";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import { describe, expect, test } from "vitest";

type Event = AgentStreamEvent;
type Lanes = { tail: StreamItem[]; head: StreamItem[] };
const none = (): Lanes => ({ tail: [], head: [] });

function receive(list: readonly Event[], start: Lanes = none(), insert?: "head"): Lanes {
  let lanes = start;
  for (let index = 0; index < list.length; index++) {
    const event = list[index];
    if (!event) continue;
    const next = applyStreamEvent({
      ...lanes,
      event,
      timestamp: fixtureTime(index + 1),
      source: "live",
      ...(insert ? { unmatchedUserMessageInsert: insert } : {}),
    });
    lanes = { tail: next.tail, head: next.head };
  }
  return lanes;
}

const kinds = (list: StreamItem[]) => list.map((row) => row.kind);
const texts = (list: StreamItem[]) => list.map((row) => ("text" in row ? row.text : row.kind));
const sent = (clientMessageId: string, text = clientMessageId, fields = {}) =>
  createUserMessage({ clientMessageId, text, timestamp: fixtureTime(), ...fields });

describe("streaming", () => {
  test("text grows in the head while the settled rows keep their identity", () => {
    const tail = [rows.user("ask")];
    const first = receive([events.answer("Reading ", "m")], { tail, head: [] });
    const second = receive([events.answer("files", "m")], first);
    expect(second.tail).toBe(tail);
    expect(second.head).toMatchObject([{ kind: "assistant_message", text: "Reading files" }]);
  });

  test("reasoning streams in the head and settles, closed, before what follows it", () => {
    const thinking = receive([events.reasoning("Inspect "), events.reasoning("the diff")]);
    expect(thinking).toMatchObject({
      tail: [],
      head: [{ kind: "thought", text: "Inspect the diff", status: "loading" }],
    });
    const call = receive([events.call()], thinking);
    expect(call.head).toEqual([]);
    expect(kinds(call.tail)).toEqual(["thought", "tool_call"]);
    expect(call.tail[0]).toMatchObject({ status: "ready" });

    const answer = receive([events.answer("Ready", "m")], thinking);
    expect(answer.tail).toMatchObject([{ kind: "thought", status: "ready" }]);
    expect(answer.head).toMatchObject([{ kind: "assistant_message", messageId: "m" }]);
  });

  test("an answer with another id settles the one before; one without an id continues it", () => {
    const first = receive([events.answer("One", "a")]);
    expect(receive([events.answer(" more")], first)).toMatchObject({
      tail: [],
      head: [{ text: "One more" }],
    });
    const next = receive([events.answer("Two", "b")], first);
    expect(texts(next.tail)).toEqual(["One"]);
    expect(texts(next.head)).toEqual(["Two"]);
  });

  test("the end of a turn settles the head, closing reasoning anywhere in the conversation", () => {
    const tail = [rows.thought("old", { status: "loading" })];
    const streaming = receive([events.answer("Done", "m")], { tail, head: [] });
    for (const end of [
      events.completed(),
      { type: "turn_failed", provider: "codex", error: "x" } as Event,
      { type: "turn_canceled", provider: "codex", reason: "user" } as Event,
    ]) {
      const ended = receive([end], streaming);
      expect(ended.head).toEqual([]);
      expect(ended.tail).toMatchObject([{ status: "ready" }, { text: "Done" }]);
    }
    const idle = none();
    const quiet = applyStreamEvent({
      ...idle,
      event: events.completed(),
      timestamp: fixtureTime(),
    });
    expect([quiet.tail, quiet.head, quiet.changedTail, quiet.changedHead]).toEqual([
      idle.tail,
      idle.head,
      false,
      false,
    ]);
  });

  test("an answer that continues the last settled answer takes it back into the head", () => {
    const settled = receive([events.answer("Saved. "), events.completed()]);
    const resumed = receive([events.answer("Now checking.")], settled);
    expect(resumed).toMatchObject({ tail: [], head: [{ text: "Saved. Now checking." }] });
    const named = receive([events.answer("First", "a"), events.completed()]);
    const another = receive([events.answer("Second", "b")], named);
    expect(another.tail).toBe(named.tail);
    expect(another.head).toMatchObject([{ messageId: "b", text: "Second" }]);
  });

  test("a new answer reusing a settled row's id gets a row of its own", () => {
    const settled = receive([events.answer("First", "m"), events.call(), events.completed()]);
    const next = receive([events.answer("Again", "m")], settled);
    expect(rowIds(next.tail)).toEqual(["m", "agent_tool_call"]);
    expect(next.head).toHaveLength(1);
    expect(next.head[0]?.id).not.toBe("m");
  });

  test("requests answered on their own card leave both lanes as they were", () => {
    const before = receive([events.answer("Ready", "m")]);
    const after = applyStreamEvent({
      ...before,
      event: {
        type: "permission_requested",
        provider: "codex",
        request: { id: "r", provider: "codex", name: "Shell", kind: "tool" },
      } as Event,
      timestamp: fixtureTime(),
    });
    expect([after.tail, after.head, after.changedTail, after.changedHead]).toEqual([
      before.tail,
      before.head,
      false,
      false,
    ]);
  });

  test("the Host position of a streamed answer belongs to the whole answer", () => {
    const cursor = { epoch: "e", seq: 42 };
    const view = applyStreamEvent({
      ...none(),
      event: events.answer("One\n\nTwo", "m"),
      timestamp: fixtureTime(),
      timelineCursor: cursor,
    });
    expect(view.head).toMatchObject([{ text: "One\n\nTwo", timelineCursor: cursor }]);
  });

  test("turn markers add no rows and keep the order", () => {
    const at = { provider: "claude" };
    const live = receive([
      events.answer("Earlier", "a1", at),
      events.user("request", { messageId: "u1" }, at),
      events.started(at),
      events.user("more", { messageId: "u2" }, at),
      events.answer("Later", "a2", at),
      events.completed(at),
    ]);
    expect(live.head).toEqual([]);
    expect(kinds(live.tail)).toEqual([
      "assistant_message",
      "user_message",
      "user_message",
      "assistant_message",
    ]);
  });
});

describe("the Host's copy of a prompt", () => {
  test("settles the head, moves the sent prompt after it and acknowledges it", () => {
    const prompt = sent("steer", "Change direction");
    const start = { tail: [], head: [...receive([events.answer("partial", "m")]).head, prompt] };
    const result = applyStreamEvent({
      ...start,
      event: events.user("Change direction", { clientMessageId: "steer", messageId: "u" }),
      timestamp: fixtureTime(1),
    });
    expect(result.head).toEqual([]);
    expect(texts(result.tail)).toEqual(["partial", "Change direction"]);
    expect(result.tail.at(-1)).toMatchObject({ id: "steer", messageId: "u" });
    expect(result.acknowledgedClientMessageIds).toEqual(["steer"]);
    const next = receive([events.answer("Turning", "n")], result);
    expect(texts(next.head)).toEqual(["Turning"]);
  });

  test("a prompt the Pane did not send is added; an empty one is not", () => {
    const added = applyStreamEvent({
      ...none(),
      event: events.user("From the terminal", { messageId: "u" }),
      timestamp: fixtureTime(),
    });
    expect(added.tail).toMatchObject([{ id: "u", text: "From the terminal" }]);
    expect(added.acknowledgedClientMessageIds).toEqual([]);
    expect(receive([events.user("  ", { messageId: "e" })])).toEqual(none());
  });

  test("prompts sent together are acknowledged one by one, in the order the Host took them", () => {
    const pending = [sent("alpha"), sent("beta")];
    const echo = (id: string) =>
      events.user(`${id}!`, { clientMessageId: id, messageId: `u-${id}` });
    const beta = receive([echo("beta")], { tail: pending, head: [] });
    expect(beta.tail[0]).toBe(pending[0]);
    expect(rowIds(beta.tail)).toEqual(["alpha", "beta"]);
    const both = receive([echo("alpha")], beta);
    expect(rowIds(both.tail)).toEqual(["beta", "alpha"]);
    expect(both.tail.map((row) => row.kind === "user_message" && row.text)).toEqual([
      "beta",
      "alpha",
    ]);
  });

  test("before the Pane has caught up, a copy updates the prompt where it is or waits in the head", () => {
    const prompt = sent("c1", "q");
    const start = { tail: [prompt], head: [rows.answer("streaming")] };
    const matched = applyStreamEvent({
      ...start,
      event: events.user("q", { clientMessageId: "c1", messageId: "u" }, { turnId: "t" }),
      timestamp: fixtureTime(1),
      unmatchedUserMessageInsert: "head",
    });
    expect(matched.head).toBe(start.head);
    expect(matched.tail).toMatchObject([{ id: "c1", messageId: "u", turnId: "t" }]);
    expect(matched.acknowledgedClientMessageIds).toEqual(["c1"]);

    const other = receive([events.user("elsewhere", { messageId: "x" })], start, "head");
    expect(other.tail).toBe(start.tail);
    expect(rowIds(other.head)).toEqual(["streaming", "x"]);
    expect(receive([events.user("", { messageId: "y" })], start, "head")).toEqual(start);
  });
});

describe("prompts the Pane sends", () => {
  test("a sent prompt follows the streaming head, or ends the settled rows when nothing streams", () => {
    const prompt = sent("c1");
    expect(appendSubmittedUserMessage({ ...none(), message: prompt })).toEqual({
      tail: [prompt],
      head: [],
    });
    const head = [rows.answer("live")];
    expect(appendSubmittedUserMessage({ tail: [], head, message: prompt }).head).toEqual([
      ...head,
      prompt,
    ]);
  });

  test("a prompt needs the client's id and is sent once", () => {
    const prompt = sent("c1");
    expect(() =>
      appendSubmittedUserMessage({ ...none(), message: rows.user("no-client-id") }),
    ).toThrow();
    expect(() =>
      appendSubmittedUserMessage({ tail: [], head: [prompt], message: prompt }),
    ).toThrow();
  });

  test("a rejected prompt is taken back unless the Host already has it", () => {
    const lanes = { tail: [sent("c1"), sent("c2", "x", { messageId: "u2" })], head: [sent("c3")] };
    const removed = removeSubmittedUserMessage({ ...lanes, clientMessageId: "c1" });
    expect(rowIds(removed.tail)).toEqual(["c2"]);
    expect(removed.head).toBe(lanes.head);
    const kept = removeSubmittedUserMessage({ ...lanes, clientMessageId: "c2" });
    expect(kept.tail).toBe(lanes.tail);
    expect(rowIds(removeSubmittedUserMessage({ ...lanes, clientMessageId: "c3" }).head)).toEqual(
      [],
    );
  });

  test("only a prompt with nothing from the Host yet counts as unanswered", () => {
    expect(isUnreconciledLocalUserMessage(sent("c"))).toBe(true);
    expect(isUnreconciledLocalUserMessage(sent("c", "x", { messageId: "u" }))).toBe(false);
    expect(
      isUnreconciledLocalUserMessage(sent("c", "x", { timelineCursor: { epoch: "e", seq: 1 } })),
    ).toBe(false);
    expect(isUnreconciledLocalUserMessage(rows.user("u", { messageId: "u" }))).toBe(false);
  });

  test("a prompt is named by the given id, else the client's, else the Host's, and needs one", () => {
    const at = fixtureTime();
    expect(createUserMessage({ id: "row", clientMessageId: "c", text: "", timestamp: at }).id).toBe(
      "row",
    );
    expect(
      createUserMessage({ clientMessageId: "c", messageId: "m", text: "", timestamp: at }).id,
    ).toBe("c");
    expect(createUserMessage({ messageId: "m", text: "", timestamp: at }).id).toBe("m");
    expect(() => createUserMessage({ text: "", timestamp: at })).toThrow();
    expect(
      createUserMessage({
        clientMessageId: "c",
        text: "",
        timestamp: at,
        images: [],
        attachments: [],
      }),
    ).toEqual({
      kind: "user_message",
      id: "c",
      clientMessageId: "c",
      text: "",
      timestamp: at,
    });
    expect(generateMessageId()).toMatch(/^msg_[0-9a-f-]{36}$/);
  });

  test("placing a prompt twice keeps one row, and the second placement changes nothing", () => {
    const prompt = sent("c1");
    const once = upsertUserMessageAcrossStream({
      ...receive([events.answer("Waiting")]),
      message: prompt,
      insert: "head",
      presentation: "existing",
    });
    expect(once.head.at(-1)).toBe(prompt);
    const twice = upsertUserMessageAcrossStream({
      ...once,
      message: prompt,
      insert: "head",
      presentation: "existing",
    });
    expect([twice.changedTail, twice.changedHead, twice.head]).toEqual([false, false, once.head]);
    expect(twice.location).toMatchObject({ lane: "head", matched: true });
  });

  test("a placement goes where it is asked, or nowhere", () => {
    const tail = [rows.user("old", { messageId: "old" })];
    const place = (insert: "tail" | "head" | "prepend-tail" | "none") =>
      upsertUserMessageAcrossStream({
        tail,
        head: [],
        message: sent("c"),
        insert,
        presentation: "existing",
      });
    expect(rowIds(place("tail").tail)).toEqual(["old", "c"]);
    expect(rowIds(place("prepend-tail").tail)).toEqual(["c", "old"]);
    expect(place("head")).toMatchObject({
      head: [{ id: "c" }],
      changedTail: false,
      changedHead: true,
    });
    expect(place("none")).toMatchObject({ tail, location: null, changedTail: false });
    expect(rowIds(upsertUserMessage(tail, sent("c"), 0))).toEqual(["c", "old"]);
  });

  test("a match keeps the shown wording or takes the new one, and gains the Host's identity", () => {
    const prompt = sent("c1", "mine", { images: [{ id: "i" } as never] });
    const echo = createUserMessage({
      clientMessageId: "c1",
      messageId: "u",
      text: "Host's",
      timestamp: fixtureTime(1),
    });
    const existing = upsertUserMessage([prompt], echo);
    expect(existing).toEqual([{ ...prompt, messageId: "u" }]);
    expect(upsertUserMessage(existing, echo)[0]).toBe(existing[0]);
    const incoming = upsertUserMessageAcrossStream({
      tail: [prompt],
      head: [],
      message: echo,
      insert: "none",
      presentation: "incoming",
    });
    expect(incoming.tail).toEqual([{ ...echo, id: "c1" }]);
    const noIdentity = sent("c1", "again");
    expect(upsertUserMessage(existing, noIdentity)[0]).toBe(existing[0]);
  });

  test("a new agent's first prompt hands its presentation to the Host's copy, once", () => {
    const local = sent("first", "", { images: [{ id: "i" } as never] });
    const history = hydrateStreamState(
      [
        events.user("setup", { messageId: "setup" }, { provider: "claude" }),
        events.user(
          "rendered",
          { messageId: "native", clientMessageId: "first" },
          { provider: "claude" },
        ),
      ].map((event, i) => ({ event, timestamp: fixtureTime(i) })),
      { source: "canonical" },
    );
    const handed = handoffCreatedAgentUserMessageToStream({
      tail: history,
      head: [],
      message: local,
    });
    expect(handed.tail).toEqual([history[0], { ...local, messageId: "native" }]);
    expect(handoffCreatedAgentUserMessageToStream({ ...handed, message: local }).tail).toEqual(
      handed.tail,
    );
    const later = receive(
      [events.user("Later", { messageId: "next" }, { provider: "claude" })],
      handed,
    );
    expect(rowIds(later.tail)).toEqual(["setup", "first", "next"]);
  });
});

describe("a page of history replacing the drawn conversation", () => {
  const at = (seq: number): TimelinePosition => ({ epoch: "e", seq });
  const replace = (
    canonical: StreamItem[],
    previous: Lanes,
    options: { preserve?: boolean; endSeq?: number | null; sending?: string[] } = {},
  ) =>
    replaceWithCanonicalStream({
      canonical,
      previousTail: previous.tail,
      previousHead: previous.head,
      sendingClientMessageIds: options.sending ?? [],
      preserveContinuity: options.preserve ?? true,
      canonicalCoverage: { epoch: "e", endSeq: options.endSeq === undefined ? 10 : options.endSeq },
    });

  test("the page's rows replace the settled ones, and sent prompts keep how they were sent", () => {
    const prompt = sent("c1", "my wording");
    const echo = rows.user("u1", {
      messageId: "u1",
      clientMessageId: "c1",
      text: "Host",
      timelineCursor: at(1),
    });
    const answer = rows.answer("a1", { timelineCursor: at(2) });
    const result = replace([echo, answer], { tail: [prompt, rows.answer("stale")], head: [] });
    expect(result.tail).toEqual([{ ...prompt, messageId: "u1", timelineCursor: at(1) }, answer]);
    expect(result.head).toEqual([]);
    expect(result.acknowledgedClientMessageIds).toEqual(["c1"]);
  });

  test("a prompt the Host has not taken yet stays at the end; one it has, after the page, moves to the head", () => {
    const waiting = sent("waiting");
    const later = sent("later", "later", { messageId: "u9", timelineCursor: at(12) });
    const result = replace([rows.answer("a", { timelineCursor: at(1) })], {
      tail: [later, waiting],
      head: [],
    });
    expect(rowIds(result.tail)).toEqual(["a", "waiting"]);
    expect(rowIds(result.head)).toEqual(["later"]);
  });

  test("the streaming head stays when it is past the page or has no Host position", () => {
    const head = [
      rows.answer("inside", { timelineCursor: at(5) }),
      rows.tool("after", { timelineCursor: at(11) }),
      rows.thought("unplaced", { status: "loading" }),
      rows.answer("other-epoch", { timelineCursor: { epoch: "old", seq: 99 } }),
    ];
    const result = replace([rows.user("q", { timelineCursor: at(1) })], { tail: [], head });
    expect(rowIds(result.head)).toEqual(["after", "unplaced"]);
  });

  test("updates to a call, task list or compaction already in the page join their rows", () => {
    const call = rows.tool("c", { status: "running", timelineCursor: at(3) });
    const list = rows.todo(
      "list",
      [{ text: "x", completed: false }],
      { type: "created", count: 1 },
      { timelineCursor: at(4) },
    );
    const compaction = rows.compaction("compact", {
      status: "loading",
      trigger: "auto",
      timelineCursor: at(2),
    });
    const head = [
      rows.tool("c", { status: "completed", timelineCursor: at(11), timestamp: fixtureTime(9) }),
      rows.todo(
        "list-2",
        [{ text: "x", completed: true }],
        { type: "completed", task: "x" },
        { timelineCursor: at(12) },
      ),
      rows.compaction("compact-2", { status: "completed", preTokens: 5, timelineCursor: at(13) }),
    ];
    const result = replace([compaction, call, list], { tail: [], head });
    expect(result.head).toEqual([]);
    expect(result.tail).toMatchObject([
      { id: "compact", status: "completed", trigger: "auto", preTokens: 5, timelineCursor: at(13) },
      {
        id: "c",
        timelineCursor: at(11),
        timestamp: fixtureTime(9),
        payload: { data: { status: "completed" } },
      },
      {
        id: "list",
        items: [{ completed: true }],
        activity: { type: "created" },
        timelineCursor: at(12),
      },
    ]);
  });

  test("a streaming answer that continues the page's last answer takes it over", () => {
    const canonical = rows.answer("a", { messageId: "m", text: "Hello", timelineCursor: at(4) });
    const live = rows.answer("live", {
      messageId: "m",
      text: "Hello world",
      timelineCursor: at(11),
    });
    const result = replace([canonical], { tail: [], head: [live] });
    expect(result.tail).toEqual([]);
    expect(result.head).toEqual([{ ...live, text: "Hello world" }]);

    const chunk = rows.answer("chunk", { messageId: "m", text: " world", timelineCursor: at(11) });
    expect(replace([canonical], { tail: [], head: [chunk] }).head).toEqual([
      { ...chunk, text: "Hello world" },
    ]);
  });

  test("without continuity only prompts still being sent survive the page", () => {
    const sending = sent("sending");
    const stale = sent("stale");
    const head = [rows.answer("live", { timelineCursor: at(11) }), sent("sending-head")];
    const result = replace(
      [rows.answer("a", { timelineCursor: at(1) })],
      { tail: [sending, stale], head },
      {
        preserve: false,
        sending: ["sending", "sending-head"],
      },
    );
    expect(rowIds(result.tail)).toEqual(["a", "sending"]);
    expect(rowIds(result.head)).toEqual(["sending-head"]);
  });

  test("a row the page already has is not drawn twice from the head", () => {
    const result = replace([rows.tool("t", { timelineCursor: at(2) })], {
      tail: [],
      head: [rows.notice("t", "dup")],
    });
    expect(rowIds(result.tail)).toEqual(["t"]);
    expect(result.head).toEqual([]);
  });

  test("echoes match the earliest sent prompt with the same id, each prompt once", () => {
    const first = sent("c", "first", { messageId: "u" });
    const second = sent("c", "second");
    const echoes = [
      rows.user("u", { messageId: "u", clientMessageId: "c", timelineCursor: at(1) }),
      rows.user("u2", { clientMessageId: "c", timelineCursor: at(2) }),
    ];
    const result = replace(echoes, { tail: [first, second], head: [] });
    expect(result.tail.map((row) => row.kind === "user_message" && row.text)).toEqual([
      "first",
      "second",
    ]);
  });
});
