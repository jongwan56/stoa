/**
 * Builders for tests that need a Pane: its agent as the Host reports it, a client that answers
 * only what the test gives it, and a Pane model holding both. Agent core tests import this module;
 * Web tests reach it through `apps/web/src/agent/test-kit`, which also disposes the models.
 */
import type { AgentReport } from "@stoa/agent-protocol/pane-wire";
import type { StoaDaemonClient } from "./client";
import { createPaneModel, type HostFeatures, type PaneModel } from "./pane-model";
import { type Agent, agentFromReport } from "./pane-snapshot";
import { FIXTURE_TIME } from "./transcript-fixtures";
import type { StreamItem } from "./transcript-types";

/** The Pane every fixture belongs to unless the test names another. */
export const FIXTURE_PANE = "fixture-pane";

/** The connection of the fixture Pane `paneId`. */
export function fixtureServer(paneId = FIXTURE_PANE): string {
  return `stoa:${paneId}`;
}

/** An idle Codex agent in `/repo`, as a Host reports it, with `fields` over it. */
export function agentReport(fields: Partial<AgentReport> = {}): AgentReport {
  const at = new Date(FIXTURE_TIME).toISOString();
  return {
    id: FIXTURE_PANE,
    provider: "codex",
    cwd: "/repo",
    title: null,
    status: "idle",
    createdAt: at,
    updatedAt: at,
    lastUserMessageAt: null,
    persistence: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    currentModeId: null,
    availableModes: [],
    model: null,
    pendingPermissions: [],
    labels: {},
    ...fields,
  };
}

/** The Pane's agent from `agentReport(fields)`. */
export function agentFixture(fields: Partial<AgentReport> = {}, paneId = FIXTURE_PANE): Agent {
  return agentFromReport(agentReport({ id: paneId, ...fields }), fixtureServer(paneId));
}

/**
 * A client whose methods are the ones given. Calling any other method fails the test, naming it,
 * so a test states every request its subject makes.
 */
export function clientFixture(methods: Partial<StoaDaemonClient> = {}): StoaDaemonClient {
  return new Proxy(methods, {
    get(target, name) {
      if (name in target) return target[name as keyof typeof target];
      if (typeof name === "symbol" || name === "then") return undefined;
      return () => {
        throw new Error(`The test's client has no ${name}`);
      };
    },
  }) as StoaDaemonClient;
}

export interface PaneFixture {
  paneId?: string;
  /** The agent's report; `null` for a Pane whose agent the Host has not reported yet. */
  agent?: Partial<AgentReport> | null;
  /** The Host's page of the conversation: the Pane counts as caught up with these rows. */
  rows?: StreamItem[];
  /** Rows the live stream is still writing. */
  head?: StreamItem[];
  features?: HostFeatures;
  /** The connected client; `null` for a Pane whose socket is closed. */
  client?: StoaDaemonClient | null;
}

/**
 * A Pane model as a connected Pane has it: its agent, the Host's page of the conversation, the
 * Host's features and a client. The caller disposes it.
 */
export function paneModelFixture({
  paneId = FIXTURE_PANE,
  agent = {},
  rows,
  head = [],
  features = {},
  client = clientFixture(),
}: PaneFixture = {}): PaneModel {
  const model = createPaneModel(fixtureServer(paneId));
  model.setClient(client);
  model.setFeatures(features);
  if (agent) model.setAgents(new Map([[paneId, agentFixture(agent, paneId)]]));
  if (rows)
    model.conversation(paneId).applyPage({
      items: rows,
      head,
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
  return model;
}
