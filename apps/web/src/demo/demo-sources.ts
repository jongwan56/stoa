/**
 * The static demo's Panes: Agent Panes talk to the development fixture Host with the demo's
 * conversations, the Git Pane reads a fixed repository, and Terminals show fixed output. What
 * needs a Host plays a short scripted answer or says that this is a demo.
 */
import { text } from "./demo-text";
import type { AgentSocket } from "../agent-relay";
import { AgentFixtureSocket } from "../components/agent-fixture";
import type { FixtureConversation } from "../components/agent-fixture-states";
import type { queryGit } from "../components/git-surface";
import type { TerminalSource } from "../components/terminal-surface";
import type { GitResult } from "../generated/protocol";
import type { AgentClientMessage } from "../generated/v3-agent-client-message.schema";
import type { PaneSources } from "../workspace-shell/pane-sources";
import { AGENTS, GIT_DIFFS, gitWorkbench, shellPrompt, TERMINALS } from "./demo-data";
import { reportAgentState } from "./demo-server";

/** How long the scripted agent takes to start and to finish its answer. */
const REPLY_START_MS = 600;
const REPLY_END_MS = 1_400;

/** The files `@` offers in every demo project. */
const MENTIONABLE = [
  "README.md",
  "package.json",
  "src/server.ts",
  "src/middleware/rate-limit.ts",
  "test/rate-limit.test.ts",
];

/** Each Agent Pane's session on the demo Host, kept across the Pane's connections as a Host keeps
 * it: the conversation, the connection that now shows it, and the scripted turn still to come. */
interface DemoSession {
  conversation: FixtureConversation;
  socket: DemoAgentSocket | null;
  turn: ReturnType<typeof setTimeout>[];
}
const sessions = new Map<string, DemoSession>();
/** Turn IDs are unique across every Pane and connection of the page. */
let turns = 0;

type ProviderAction = Extract<AgentClientMessage, { type: "providerAction" }>;

/** A demo Agent Pane's connection: the fixture Host, with a scripted answer to what is sent. */
class DemoAgentSocket extends AgentFixtureSocket {
  private readonly session: DemoSession;
  constructor(private readonly paneId: string) {
    const agent = AGENTS[paneId];
    if (!agent) throw new Error(`The demo has no agent for Pane ${paneId}`);
    let session = sessions.get(paneId);
    if (!session) {
      session = { conversation: agent.conversation(), socket: null, turn: [] };
      sessions.set(paneId, session);
    }
    super({
      publish: () => {},
      conversation: session.conversation,
      paneId,
      agent: { id: paneId, cwd: agent.cwd },
    });
    this.session = session;
    session.socket = this;
  }

  override send(data: string) {
    const message = JSON.parse(data) as AgentClientMessage;
    // Forking starts another agent session, which needs a Host.
    if (message.type === "forkAgent") {
      this.emit({
        type: "commandReceipt",
        operationId: message.operationId,
        accepted: false,
        code: text("demo.notice.hostRequired"),
      });
      return;
    }
    if (message.type !== "providerAction" || message.action.type !== "provider")
      return super.send(data);
    const { method } = message.action;
    const args = message.action.args as unknown[];
    const request = args[0] as
      | { type?: string; requestId?: string; agentId?: string; query?: string }
      | undefined;
    if (method === "send") {
      this.answer(message, this.snapshotValue().snapshot.providerState);
      this.reply(args);
      return;
    }
    // Rewinding changes the agent's own record and the project's files, which need a Host.
    if (method === "protocol" && request?.type === "agent.rewind.request") {
      this.answer(message, {
        messages: [
          {
            type: "agent.rewind.response",
            payload: {
              requestId: request.requestId,
              agentId: request.agentId,
              ok: false,
              error: text("demo.notice.hostRequired"),
            },
          },
        ],
      });
      return;
    }
    if (method === "protocol" && request?.type === "list_commands_request") {
      this.answer(message, {
        messages: [
          {
            type: "list_commands_response",
            payload: {
              requestId: request.requestId,
              agentId: this.paneId,
              commands: [{ name: "review", description: "Review the current changes" }],
              error: null,
            },
          },
        ],
      });
      return;
    }
    if (method === "protocol" && request?.type === "directory_suggestions_request") {
      const query = (request.query ?? "").toLowerCase();
      this.answer(message, {
        messages: [
          {
            type: "directory_suggestions_response",
            payload: {
              requestId: request.requestId,
              directories: [],
              entries: MENTIONABLE.filter((path) => query && path.includes(query)).map((path) => ({
                path,
                kind: "file",
              })),
              error: null,
            },
          },
        ],
      });
      return;
    }
    const answers =
      method === "respond" ||
      (method === "protocol" && request?.type === "agent_permission_response");
    const stops =
      method === "interrupt" || (method === "protocol" && request?.type === "cancel_agent_request");
    // A stopped turn says nothing more.
    if (stops) this.cancelTurn();
    super.send(data);
    if (answers) this.continueAfterAnswer();
    if (stops) reportAgentState(this.paneId, { state: "interrupted" });
  }

  /** The Host's result and receipt for one provider action. */
  private answer(message: ProviderAction, value: unknown) {
    this.emit({
      type: "providerActionResult",
      attachmentId: message.attachmentId,
      operationId: message.operationId,
      result: { type: "provider", value },
    });
    this.emit({
      type: "commandReceipt",
      operationId: message.operationId,
      accepted: true,
      code: "accepted",
    });
  }

  /** Shows the sent message, then answers it the way an agent's turn does. */
  private reply(args: unknown[]) {
    const [prompt, clientMessageId] = args as [{ text?: string }, string];
    const turnId = `demo-turn-${++turns}`;
    const provider = this.runtime.provider;
    // A message sent while the agent answers takes the place of that answer.
    this.cancelTurn();
    // The agent's record of the prompt, which names the Pane's own message it confirms.
    this.event({
      type: "timeline",
      provider,
      turnId,
      item: {
        type: "user_message",
        messageId: `${turnId}-prompt`,
        clientMessageId,
        text: prompt.text ?? "",
      },
    });
    this.event({ type: "turn_started", provider, turnId });
    reportAgentState(this.paneId, { state: "running" });
    this.finishTurn(turnId, text("demo.agent.reply"));
  }

  /** After the person answers the agent's question, its turn ends with the demo's word. */
  private continueAfterAnswer() {
    const turnId = `demo-turn-${++turns}`;
    this.cancelTurn();
    this.event({ type: "turn_started", provider: this.runtime.provider, turnId });
    reportAgentState(this.paneId, { state: "running" });
    this.finishTurn(turnId, text("demo.agent.answered"));
  }

  /** Ends the turn after a while, on whichever connection then shows the Pane: the session goes
   * on while the Pane reconnects, as a Host's does. */
  private finishTurn(turnId: string, answer: string) {
    const provider = this.runtime.provider;
    const session = this.session;
    session.turn = [
      setTimeout(() => {
        session.socket?.event({
          type: "timeline",
          provider,
          turnId,
          item: { type: "assistant_message", messageId: `${turnId}-answer`, text: answer },
        });
      }, REPLY_START_MS),
      setTimeout(() => {
        session.turn = [];
        session.socket?.event({ type: "turn_completed", provider, turnId }, "idle");
        reportAgentState(this.paneId, { state: "completed" });
      }, REPLY_END_MS),
    ];
  }

  private cancelTurn() {
    for (const timer of this.session.turn) clearTimeout(timer);
    this.session.turn = [];
  }
}

/** The Git Pane's answers from the demo repository; fetching, pulling and pushing need a Host. */
const demoGit: typeof queryGit = async (_paneId, query): Promise<GitResult> => {
  switch (query.type) {
    case "workbench":
      return gitWorkbench();
    case "files":
      return {
        type: "files",
        files: Object.keys(GIT_DIFFS).map((path) => ({
          path,
          status: path.startsWith("test/") ? "A" : "M",
        })),
      };
    case "fileDiff": {
      const diff = GIT_DIFFS[query.path];
      if (!diff) throw new Error(`The demo repository has no diff for ${query.path}`);
      return { type: "diff", text: diff };
    }
    default:
      throw new Error(text("demo.notice.hostRequired"));
  }
};

/** A Terminal that shows its fixed output, echoes what is typed and says commands don't run. */
function demoTerminal(paneId: string): TerminalSource {
  const scene = TERMINALS[paneId] ?? { directory: "~", output: "" };
  const prompt = shellPrompt(scene.directory);
  let line = "";
  return {
    output: scene.output + prompt,
    input(data, write) {
      // Arrow keys and other escape sequences move nothing in a shell that runs nothing.
      if (data.startsWith("\x1b")) return;
      for (const char of data) {
        if (char === "\r") {
          write(
            line.trim()
              ? `\r\n\x1b[2m${text("demo.terminal.notice")}\x1b[0m\r\n${prompt}`
              : `\r\n${prompt}`,
          );
          line = "";
        } else if (char === "\x7f") {
          if (!line) continue;
          line = line.slice(0, -1);
          write("\b \b");
        } else if (char === "\x03") {
          line = "";
          write(`^C\r\n${prompt}`);
        } else if (char >= " ") {
          line += char;
          write(char);
        }
      }
    },
  };
}

export function demoPaneSources(): PaneSources {
  return {
    agentSocket: (paneId) => new DemoAgentSocket(paneId) as unknown as AgentSocket,
    git: demoGit,
    terminal: demoTerminal,
  };
}
