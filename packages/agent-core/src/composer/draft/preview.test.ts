import type { PendingCreateAttempt } from "@stoa/agent-core/create-agent";
import { DRAFT_CAPABILITIES, draftPreview } from "@stoa/agent-core/draft-transcript";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import { expect, test } from "vitest";

const place = { serverId: "studio", tabId: "tab-9", cwd: "/home/me/notes" };
const at = 1_750_000;

function attempt(change: Partial<PendingCreateAttempt> = {}): PendingCreateAttempt {
  return {
    draftId: "draft_9",
    serverId: "studio",
    agentId: null,
    clientMessageId: "draft_9:initial-message",
    text: "Summarise yesterday's notes",
    timestamp: at,
    lifecycle: "active",
    ...change,
  };
}

test.each(["active", "sent"] as const)(
  "a first prompt that is %s shows as the draft's message with a turn starting",
  (lifecycle) => {
    const outline: AgentAttachment = {
      type: "text",
      title: "Outline",
      text: "1. Intro",
      mimeType: "text/plain",
    };
    const shot = {
      id: "img-1",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: "img-1",
      createdAt: at,
    };
    const preview = draftPreview(
      attempt({ lifecycle, images: [shot], attachments: [outline] }),
      place,
    );
    expect(preview?.agent).toEqual({
      id: "tab-9",
      serverId: "studio",
      cwd: "/home/me/notes",
      status: "running",
      capabilities: DRAFT_CAPABILITIES,
    });
    expect(preview?.rows).toEqual([
      {
        kind: "user_message",
        id: "draft_9:initial-message",
        clientMessageId: "draft_9:initial-message",
        text: "Summarise yesterday's notes",
        timestamp: new Date(at),
        images: [shot],
        attachments: [outline],
      },
    ]);
    expect(preview?.sending).toEqual([{ clientMessageId: "draft_9:initial-message" }]);
    expect(preview?.turn.running).toBe(true);
  },
);

test("an empty first prompt shows only the turn starting", () => {
  const preview = draftPreview(attempt({ text: "", images: [], attachments: [] }), place);
  expect(preview?.rows).toEqual([]);
  expect(preview?.turn.running).toBe(true);
});

test.each([
  ["no attempt", undefined, place],
  ["a failed attempt", attempt({ lifecycle: "abandoned" }), place],
  ["an attempt on another Host", attempt({ serverId: "laptop" }), place],
  ["no working directory", attempt(), { ...place, cwd: null }],
])("nothing shows for %s", (_, pending, where) => {
  expect(draftPreview(pending, where)).toBeNull();
});
