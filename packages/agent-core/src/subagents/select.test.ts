import type { ProviderSubagentDescriptorPayload } from "@stoa/agent-protocol/pane-wire";
import { describe, expect, it } from "vitest";
import { subagentRowsOf } from "./select";

// Stoa: a provider subagent's title and facts in the App's language (patch 0032).
describe("a provider subagent row in Korean", () => {
  const descriptor = (
    overrides: Partial<ProviderSubagentDescriptorPayload>,
  ): ProviderSubagentDescriptorPayload => ({
    id: "child",
    parentAgentId: "parent",
    provider: "claude",
    title: "Explore",
    description: "Look around",
    status: "running",
    createdAt: "2026-11-16T00:00:00.000Z",
    updatedAt: "2026-11-16T00:00:00.000Z",
    toolCallId: "child",
    ...overrides,
  });
  const rows = (subagent: ProviderSubagentDescriptorPayload) =>
    subagentRowsOf(
      {
        descriptors: new Map([["server\0parent\0child", subagent]]),
        hiddenFromTrack: new Set(),
      },
      { serverId: "server", parentAgentId: "parent" },
      true,
    );

  it("says the runtime's facts and fallback title in the App's language", () => {
    const [row] = rows(
      descriptor({
        title: "Claude subagent",
        titleText: { kind: "claude.subagent" },
        subtitle: "Explore · Sonnet 5 · Extra High · 1.2k tokens",
        subtitleText: {
          kind: "subagent.facts",
          params: { title: "Explore", model: "Sonnet 5", effort: "xhigh", tokens: 1234 },
        },
      }),
    );
    expect(row).toMatchObject({
      title: "Claude 하위 에이전트",
      subtitle: "Explore · Sonnet 5 · 매우 높음 · 1.2k 토큰",
    });
  });

  it("keeps the runtime's words when it sent no text", () => {
    const [row] = rows(descriptor({ subtitle: "Explore · Sonnet 5" }));
    expect(row).toMatchObject({ title: "Explore", subtitle: "Explore · Sonnet 5" });
  });
});
