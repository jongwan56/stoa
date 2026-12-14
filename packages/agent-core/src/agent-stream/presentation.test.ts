import { createConversationPresentation } from "@stoa/agent-core/conversation-presentation";
import { layoutConversationWindow } from "@stoa/agent-core/conversation-window";
import { createReadingAnchor } from "@stoa/agent-core/reading-position";
import {
  hydrateStreamState,
  type StreamItem,
  type ToolCallItem,
  type UserMessageItem,
} from "@stoa/agent-core/transcript";
import { describe, expect, test } from "vitest";

const stamp = new Date("2026-11-20T09:00:00Z");
const collapsed = "collapseToolCalls";
const turnFolded = "collapseTurns";
const ids = (rows: StreamItem[]) => rows.map(({ id }) => id);
const text = (id: string, text = id): UserMessageItem => ({
  kind: "user_message",
  id,
  text,
  timestamp: stamp,
});
const response = (id: string, text = id): StreamItem => ({
  kind: "assistant_message",
  id,
  text,
  timestamp: stamp,
});
function call(id: string, name = "shell", turnId?: string) {
  return {
    id,
    turnId,
    kind: "tool_call",
    timestamp: stamp,
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name,
        status: "completed",
        error: null,
        detail: { type: "shell", command: "cargo check" },
      },
    },
  } satisfies ToolCallItem;
}

type Renderer = ReturnType<typeof createConversationPresentation>;
type Inputs = Parameters<Renderer>[0];

function renderer() {
  const present = createConversationPresentation();
  return (tail: StreamItem[], overrides: Partial<Inputs> = {}) =>
    present({
      tail,
      head: [],
      display: collapsed,
      expandedTurnHostIds: new Set(),
      isTurnActive: false,
      ...overrides,
    });
}

describe("native message presentation", () => {
  const words = "Check the build.\nThe second line includes <mark>literal XML</mark>.";
  const envelope = `<spoken-input>\n${words}\n</spoken-input>\n<instruction>This message was spoken by the user. Respond using the speak tool only, not normal messages, because the user may not be looking at the chat.</instruction>`;

  test("paragraphs, fences and quotes remain one growing assistant record", () => {
    const markdown = [
      "Summarize the changes.",
      "Run the checks.",
      "```sh\ncargo test\n```",
      "> Completed",
    ].join("\n\n");
    const paint = renderer();
    for (const endpoint of [10, 30, markdown.length]) {
      const history = hydrateStreamState([
        {
          event: {
            type: "timeline",
            provider: "codex",
            item: {
              type: "assistant_message",
              text: markdown.slice(0, endpoint),
              messageId: "answer",
            },
          },
          timestamp: stamp,
        },
      ]);
      const page = paint([], { head: history, isTurnActive: true });
      expect([...page.tail, ...page.head]).toEqual(history);
      expect(history).toHaveLength(1);
    }
  });

  test.each(["retained", "live"] as const)(
    "shows only spoken words but keeps the %s record identities",
    (source) => {
      const raw = Object.freeze({
        ...text("record", envelope),
        messageId: "provider-id",
        clientMessageId: "client-id",
        turnId: "provider-turn",
        timelineCursor: { epoch: "provider-epoch", seq: 12 },
      });
      const live = source === "live";
      const paint = renderer();
      const draw = () => paint(live ? [] : [raw], { head: live ? [raw] : [], isTurnActive: live });
      const view = draw();
      const rows = [...view.tail, ...view.head];
      expect(rows).toEqual([{ ...raw, text: words }]);
      expect([...draw().tail, ...draw().head][0]).toBe(rows[0]);
      const model = layoutConversationWindow({
        tail: view.tail,
        head: view.head,
        compact: true,
        runningSince: stamp,
        running: live,
      });
      expect([...model.history, ...model.segments.liveHead]).toEqual(rows);
      expect(raw.text).toBe(envelope);
    },
  );

  test("recovers multiline speech from an archived input wrapper", () => {
    const stored = text("speech", `<spoken-input>\n${words}\n</spoken-input>`);
    expect(renderer()([stored]).tail).toEqual([{ ...stored, text: words }]);
  });

  test("does not reinterpret assistant examples, quoted XML or unfinished user wrappers", () => {
    const stored = [
      text("normal", "An ordinary message"),
      response("assistant-example", envelope),
      text("unfinished", "<spoken-input>open"),
      text("example", `Document this syntax: ${envelope}`),
      text(
        "xml",
        "<spoken-input>Example</spoken-input><instruction>Explain this XML.</instruction>",
      ),
    ];
    const result = renderer()(stored).tail;
    expect(result).toEqual(stored);
    for (const [index, record] of stored.entries()) expect(result[index]).toBe(record);
  });

  test("the delivery of an agent message is a bubble with its native sender and turn", () => {
    const sender = { id: "reviewer", title: "Workspace Reviewer" };
    const base = call("delivery", "agent_message", "review-turn");
    const delivered: ToolCallItem = {
      ...base,
      payload: {
        ...base.payload,
        data: {
          ...base.payload.data,
          agentMessage: { event: "message", sender, text: "Verified" },
        },
      },
    };
    expect(renderer()([delivered]).tail).toMatchObject([
      { kind: "user_message", id: "delivery", turnId: "review-turn", sender, text: "Verified" },
    ]);
  });
});

describe("folded and live history views", () => {
  const example = () => [
    text("prompt", "Fix lint"),
    call("first"),
    call("last"),
    response("answer", "Done"),
  ];

  test("an opened turn renders individual tools under the same summary", () => {
    const view = renderer()(example(), {
      display: turnFolded,
      expandedTurnHostIds: new Set(["prompt"]),
    });
    expect(ids(view.tail)).toEqual(["prompt", "turn-summary:prompt", "first", "last", "answer"]);
    expect(view.groupsByHostId.size).toBe(0);
    expect(view.readingRowReplacements.get("last")).toBeUndefined();
  });

  test.each([null, "next-turn"])(
    "a pending run with id %s leaves the prior turn folded",
    (activeTurnId) => {
      const rows = example()
        .slice(0, 1)
        .concat(call("last"), response("answer"))
        .map((row) => ({ ...row, turnId: "old" }));
      const view = renderer()(rows, { display: turnFolded, activeTurnId, isTurnActive: true });
      expect(ids(view.tail)).toEqual(["prompt", "turn-summary:prompt", "answer"]);
    },
  );

  test.each([collapsed, turnFolded] as const)(
    "prepending work keeps the stationary reader under %s",
    (display) => {
      const render = renderer();
      const first = call("earlier");
      const latest = call("recent");
      const anchor = createReadingAnchor();
      const before = render([latest], { display });
      const id = before.tail[0]?.id ?? "";
      anchor.reconcile(0, [{ id, top: 50, height: 100 }]);

      const joined = render([first, latest], { display });
      const group = joined.tail[0]?.id ?? "";
      expect(anchor.getRowId(joined.readingRowReplacements)).toBe(group);
      expect(
        anchor.reconcile(
          0,
          [{ id: group, top: 450, height: 100 }],
          false,
          joined.readingRowReplacements,
        ),
      ).toBe(400);
      expect(anchor.getRowId()).toBe(group);

      const fold = render([text("prompt"), first, latest, response("answer")], {
        display: turnFolded,
      });
      expect(fold.readingRowReplacements.get(latest.id)).toBe("prompt");
      expect(anchor.getRowId(fold.readingRowReplacements)).toBe("prompt");
      const open = render([first, latest], { display: "full" });
      expect(open.readingRowReplacements.get(latest.id)).toBeUndefined();
    },
  );

  test("turn separation and the Expand thinking setting both shape the group", () => {
    const thought: StreamItem = {
      kind: "thought",
      id: "reason",
      timestamp: stamp,
      text: "Checking",
      status: "ready",
      turnId: "run",
    };
    const source = [call("before", "shell", "run"), thought, call("after", "shell", "run")];
    const paint = renderer();
    expect(paint(source).groupsByHostId.get("before")?.run.calls).toEqual(source);
    const expanded = paint(source, { autoExpandReasoning: true });
    expect(ids(expanded.tail)).toEqual(ids(source));
    expect(expanded.groupsByHostId.has("reason")).toBe(false);
    const next = paint([...source, { ...thought, id: "fresh", turnId: "new" }]);
    expect(ids(next.tail)).toEqual(["before", "fresh"]);
  });

  test.each([false, true])(
    "opening a turn shows its reasoning independently of Expand thinking = %s",
    (autoExpandReasoning) => {
      const rows: StreamItem[] = [
        text("prompt"),
        { kind: "thought", id: "reason", timestamp: stamp, text: "Checking", status: "ready" },
        call("check"),
        response("answer"),
      ];
      const paint = renderer();
      const entry = { display: turnFolded, autoExpandReasoning } as const;
      expect(ids(paint(rows, entry).tail)).not.toContain("reason");
      const view = paint(rows, { ...entry, expandedTurnHostIds: new Set(["prompt"]) });
      expect(ids(view.tail)).toEqual([
        "prompt",
        "turn-summary:prompt",
        "reason",
        "check",
        "answer",
      ]);
      expect(view.turns.nestedItemIds.has("reason")).toBe(true);
      expect(view.groupsByHostId.size).toBe(0);
    },
  );
});

describe("references to files in provider records", () => {
  const firstId = "019a0042-14c2-7000-8000-000000000021";
  const secondId = "019a0042-14c2-7000-8000-000000000022";
  const firstName = "분기 보고서 최종.txt";
  const path = `/home/dev/.stoa/uploads/2026-11-20/${firstId}/${firstName}`;
  const winPath = `C:\\Users\\Dev User\\.stoa\\uploads\\2026-11-20\\${secondId}\\notes.pdf`;
  const fileRecord = (id: string, path: string, fileName: string, size = 0, mimeType = "") => ({
    type: "uploaded_file" as const,
    id,
    path,
    fileName,
    size,
    mimeType,
  });
  function show(source: string, attachments?: UserMessageItem["attachments"]) {
    return renderer()([], { head: [{ ...text("upload", source), attachments }] }).head[0];
  }

  test("trailing upload paths render as files without dropping ordinary paths in prose", () => {
    expect(show(`Compare this with /tmp/check.\n${path}\n${winPath}`)).toMatchObject({
      text: "Compare this with /tmp/check.",
      attachments: [
        fileRecord(firstId, path, firstName),
        fileRecord(secondId, winPath, "notes.pdf"),
      ],
    });
    expect(show(path)).toMatchObject({
      text: "",
      attachments: [fileRecord(firstId, path, firstName)],
    });
  });

  test("a path in the middle of the prompt and an existing attachment each keep their meaning", () => {
    const source = `${path}\nis the file I mean`;
    expect(show(source)).toMatchObject({ text: source });
    const original = fileRecord(firstId, firstId, '보고서 "확정".txt', 53, "text/plain");
    expect(show(`Read this\n${path}`, [original])).toMatchObject({
      text: "Read this",
      attachments: [original],
    });
  });
});
