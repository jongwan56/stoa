// @vitest-environment jsdom

import { applyStreamEvent, reduceStreamUpdate } from "@stoa/agent-core/transcript";
import { AgentTimelineItemPayloadSchema, HostMessageSchema } from "@stoa/agent-protocol/pane-wire";
import { UNSUPPORTED_RAW_LIMIT } from "@stoa/agent-protocol/unsupported-items";
import { screen } from "@testing-library/dom";
import { describe, expect, test } from "vitest";
import { mountView } from "../test-kit";
import { UnsupportedItemRow } from "./unsupported-item";

// What a provider sent that the conversation cannot draw stays in the Pane: an item by its kind
// with the copy of what it carried (Stoa patch 0020). A request it cannot answer is in
// `prompts/prompts.test.tsx`.

describe("a newer Host's timeline item", () => {
  const future = { type: "map_card", provider: "claude", center: [37.5, 127] };

  test("passes the wire schema as an unsupported item named by its type", () => {
    expect(AgentTimelineItemPayloadSchema.parse(future)).toEqual({
      type: "unsupported",
      kind: "map_card",
      raw: JSON.stringify(future, null, 2),
    });
    // A known item that breaks its own schema still fails: only unknown types are tolerated.
    expect(AgentTimelineItemPayloadSchema.safeParse({ type: "assistant_message" }).success).toBe(
      false,
    );
  });

  test("keeps the message that carries it valid in the wire schema", () => {
    const parsed = HostMessageSchema.safeParse({
      type: "agent_stream",
      payload: {
        agentId: "pane",
        timestamp: "2026-11-16T00:00:00.000Z",
        event: { type: "timeline", provider: "claude", item: future },
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toMatchObject({
      payload: { event: { item: { type: "unsupported", kind: "map_card" } } },
    });
  });

  test("arriving live after streamed text lands after that text, where replay puts it", () => {
    const timestamp = new Date("2026-11-16T00:00:00.000Z");
    const text = applyStreamEvent({
      tail: [],
      head: [],
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "hi", messageId: "a1" },
      },
      timestamp,
    });
    // As a Stop hook summary arrives after the answer it follows.
    const summary = applyStreamEvent({
      tail: text.tail,
      head: text.head,
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "unsupported",
          provider: "claude",
          kind: "system/stop_hook_summary",
          raw: "{}",
        },
      },
      timestamp,
    });
    expect([...summary.tail, ...summary.head].map((item) => item.kind)).toEqual([
      "assistant_message",
      "unsupported",
    ]);
  });

  test("becomes an unsupported row of the conversation", () => {
    const timestamp = new Date("2026-11-16T00:00:00.000Z");
    const rows = reduceStreamUpdate(
      [],
      { type: "timeline", provider: "claude", item: future as never },
      timestamp,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "unsupported",
        itemKind: "map_card",
        raw: JSON.stringify(future, null, 2),
        timestamp,
      }),
    ]);
    expect(
      reduceStreamUpdate(
        rows,
        {
          type: "timeline",
          provider: "codex",
          item: {
            type: "unsupported",
            provider: "codex",
            kind: "warning",
            raw: "{}",
            truncated: true,
          },
        },
        timestamp,
      ).at(-1),
    ).toMatchObject({
      kind: "unsupported",
      provider: "codex",
      itemKind: "warning",
      truncated: true,
    });
  });
});

describe("an unsupported item", () => {
  test("names its kind and opens to the copy of what it carried", async () => {
    const raw = JSON.stringify(
      { type: "system", subtype: "notification", text: "MCP failed" },
      null,
      2,
    );
    const { container } = mountView(UnsupportedItemRow, { kind: "system/notification", raw });
    const row = screen.getByRole("button", { name: "지원하지 않는 항목: system/notification" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("MCP failed");
    row.click();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain('"text": "MCP failed"');
    expect(container.textContent).not.toContain("자만 보입니다");
  });

  test("says when its copy was cut short", async () => {
    const raw = "x".repeat(UNSUPPORTED_RAW_LIMIT);
    const { container } = mountView(UnsupportedItemRow, {
      kind: "item/sleep",
      raw,
      truncated: true,
    });
    screen.getByRole("button", { name: "지원하지 않는 항목: item/sleep" }).click();
    expect(container.textContent).toContain("처음 4,000자만 보입니다.");
  });
});
