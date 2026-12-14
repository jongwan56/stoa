import { AgentReportSchema } from "@stoa/agent-protocol/pane-wire";
import type {
  AgentRuntimeSnapshot,
  AgentTimelineItem,
} from "./generated/v3-agent-daemon-message.schema";

/** Matching Stoa summaries and provider rows for transport tests only. Production never
 * reconstructs the provider timeline from a Stoa notification summary. */
export function providerFixture(
  items: AgentTimelineItem[] = [],
  state = "idle",
  epoch = "epoch",
  sequence = 1,
) {
  const rows = items
    .filter((item) => ["userMessage", "progress", "finalAnswer", "error"].includes(item.kind))
    .map((item, index) => ({
      seq: index + 1,
      seqStart: index + 1,
      seqEnd: index + 1,
      sourceSeqRanges: [{ startSeq: index + 1, endSeq: index + 1 }],
      collapsed: [],
      timestamp: new Date(1700000000000 + index * 1000).toISOString(),
      turnId: item.turnId ?? "turn",
      item: {
        type: item.kind === "userMessage" ? "user_message" : "assistant_message",
        messageId: item.id,
        text: item.text ?? item.detail ?? item.title ?? "",
      },
    }));
  const snapshot = {
    provider: "codex",
    lifecycle: state === "running" ? "running" : "idle",
    sessionId: "fixture-native",
    sequence,
    timeline: {
      epoch,
      direction: "tail",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: rows.length, nextSeq: rows.length + 1 },
      hasOlder: false,
      hasNewer: false,
      startSeq: rows.length ? 1 : null,
      endSeq: rows.length || null,
      rows,
    },
    capabilities: {
      supportsStreaming: true,
      supportsRewindConversation: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    runtime: { provider: "codex", sessionId: "fixture-native" },
    features: [],
    persistence: null,
    activeTurns: state === "running" ? ["turn"] : [],
    subagents: [],
    stoaMessageMetadata: Object.fromEntries(
      items
        .filter((item) => item.kind === "userMessage")
        .map((item) => [
          item.id,
          { displayText: item.text ?? "", attachments: item.attachments ?? [] },
        ]),
    ),
    pendingPermissions: items
      .filter((item) => ["approval", "question"].includes(item.kind) && item.status === "pending")
      .map((item) => ({
        id: item.id,
        provider: "codex",
        kind: item.kind === "question" ? "question" : "tool",
        name: item.kind === "question" ? "AskUserQuestion" : (item.title ?? "Command"),
        title: item.title,
        input: {
          questions: item.questions?.map((question) => ({
            ...question,
            header: question.header ?? question.id,
          })),
        },
      })),
  };
  return {
    ...snapshot,
    agent: AgentReportSchema.parse({
      id: "fixture",
      provider: snapshot.provider,
      cwd: "/tmp",
      model: null,
      thinkingOptionId: null,
      createdAt: new Date(1700000000000).toISOString(),
      updatedAt: new Date(1700000000000).toISOString(),
      lastUserMessageAt: null,
      status: snapshot.lifecycle,
      activeTurn: state === "running" ? { turnId: "turn", startedAt: null } : null,
      capabilities: snapshot.capabilities,
      currentModeId: null,
      availableModes: [],
      features: snapshot.features,
      pendingPermissions: snapshot.pendingPermissions,
      persistence: null,
      runtimeInfo: snapshot.runtime,
      title: null,
      labels: {},
      requiresAttention: false,
    }),
  };
}
export function withProviderFixture<T extends AgentRuntimeSnapshot>(snapshot: T) {
  const state = providerFixture(
    snapshot.items,
    snapshot.state,
    snapshot.streamEpoch ?? "epoch",
    snapshot.runtimeSequence ?? 1,
  );
  // A real Host always reports the agent working directory.
  state.agent.cwd = snapshot.metadata?.cwd ?? "/tmp";
  // A test may give the Host's workspace features, which the fixture keeps.
  const features = (snapshot.providerState as { workspaceFeatures?: Record<string, boolean> })
    ?.workspaceFeatures;
  return {
    ...snapshot,
    providerState: features ? { ...state, workspaceFeatures: features } : state,
  };
}

export function wireFixture(value: unknown, reset = true): unknown {
  const message = value as { type?: string; snapshot?: AgentRuntimeSnapshot };
  if (message.type !== "snapshot" || !message.snapshot) return value;
  const snapshot = withProviderFixture(message.snapshot);
  if (((message as { chunkCount?: number }).chunkCount ?? 0) > 1 && message.snapshot.providerState)
    snapshot.providerState = message.snapshot.providerState as typeof snapshot.providerState;
  snapshot.providerState.timeline.reset = reset;
  return { ...message, snapshot };
}
