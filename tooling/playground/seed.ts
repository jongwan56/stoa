/**
 * Seeds a running disposable Playground through the Server API and development Daemon CLI.
 * Live QA can start with populated Workspaces, split Tabs, and ready invite links.
 *
 * Usage: `bun tooling/playground/seed.ts <playground root> [workspace|multi]`
 */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeLayoutMutation } from "../../apps/web/src/e2e/layout-mutation";
import type { LayoutMutation } from "../../apps/web/src/e2e/layout-mutation-command";
import type { HostValueWriter } from "../../apps/web/src/e2e/stored-values";
import type {
  BootstrapSnapshot,
  ClientMessage,
  ServerMessage,
} from "../../apps/web/src/generated/protocol";
import { PROTOCOL_MAJOR } from "../../apps/web/src/generated/protocol";
import type { MutationReceipt } from "../../apps/web/src/generated/v3-http-api.schema";
import { type PlaygroundInvite, playgroundInvite } from "./invite";
import { seedDevice } from "./seed-device";

export type SeedScenario = "workspace" | "multi";

export const SEED_SCENARIOS: readonly SeedScenario[] = ["workspace", "multi"];

export function parseSeedScenario(raw: string): SeedScenario {
  if (raw === "workspace" || raw === "multi") return raw;
  throw new Error(
    `unknown --seed scenario "${raw}" (expected one of: ${SEED_SCENARIOS.join(", ")})`,
  );
}

export interface SeededWorkspace {
  id: string;
  name: string;
  tabs: { id: string; name: string; paneIds: string[] }[];
}

export interface SeedResult {
  scenario: SeedScenario;
  daemonId: string;
  workspaces: SeededWorkspace[];
  /** One-time device invitation in the seeded person's bundle, ready to open in a browser. */
  invite: PlaygroundInvite;
  /** Optional second-person Host invitation (populated by the `multi` scenario). */
  collaboratorInvite?: PlaygroundInvite;
}

export type SeedFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface SeedContext {
  serverUrl: string;
  origin: string;
  daemonId: string;
  cookie: string;
  hostKey: HostValueWriter;
  openGitPane: (paneId: string) => Promise<void>;
  invite: (kind: "device" | "daemon") => Promise<PlaygroundInvite>;
  fetchImpl?: SeedFetch;
  uuid?: () => string;
}

/** Subscribe before reading bootstrap so a Host that becomes Ready during the read is visible. */
async function waitForReadyHost(
  context: SeedContext,
  fetchImpl: SeedFetch,
  clientId: string,
  cookie: string,
): Promise<void> {
  const headers = { origin: context.origin, cookie, "x-stoa-protocol": String(PROTOCOL_MAJOR) };
  const url = new URL("/ws/client", context.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // The DOM declaration omits Bun's authenticated WebSocket constructor options.
  const StatusSocket = WebSocket as typeof WebSocket & {
    new (url: URL, options: Bun.WebSocketOptions): WebSocket;
  };
  const socket = new StatusSocket(url, { headers });
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error(`Host ${context.daemonId} did not become ready`)),
    30_000,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason));
      socket.onerror = () => reject(new Error("Could not watch Host status"));
      socket.onclose = () => reject(new Error("Host status connection closed before readiness"));
      socket.onopen = () => {
        const hello: ClientMessage = {
          type: "hello",
          clientId,
          versions: { minimum: PROTOCOL_MAJOR, maximum: PROTOCOL_MAJOR },
          capabilities: [],
          resumeAfter: 0,
        };
        socket.send(JSON.stringify(hello));
      };
      socket.onmessage = async ({ data }) => {
        try {
          const message = JSON.parse(String(data)) as ServerMessage;
          if (message.type === "welcome") {
            const response = await fetchImpl(new URL("/api/bootstrap", context.serverUrl), {
              headers,
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`GET /api/bootstrap: ${response.status} ${await response.text()}`);
            }
            const snapshot = (await response.json()) as BootstrapSnapshot;
            if (
              snapshot.daemons.some(
                ({ id, status }) => id === context.daemonId && status === "online",
              )
            ) {
              resolve();
            }
          } else if (
            message.type === "daemonStatus" &&
            message.daemonId === context.daemonId &&
            message.status === "online"
          ) {
            resolve();
          } else if (message.type === "error") {
            throw new Error(`Host status connection: ${message.code} ${message.message}`);
          }
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    clearTimeout(timeout);
    controller.abort();
    socket.close();
  }
}

/** Runs the requested seed scenario against `serverUrl` through the registered seed device and
 * the real mutation API. */
export async function seedPlaygroundWithApi(
  scenario: SeedScenario,
  context: SeedContext,
): Promise<SeedResult> {
  const fetchImpl = context.fetchImpl ?? fetch;
  const uuid = context.uuid ?? randomUUID;
  const clientId = uuid();

  await waitForReadyHost(context, fetchImpl, clientId, context.cookie);

  const mutate = async (command: LayoutMutation) => {
    const mutation = await encodeLayoutMutation(
      { clientId, mutationId: uuid(), preconditions: [], command },
      async () => context.hostKey,
    );
    const response = await fetchImpl(new URL("/api/mutations", context.serverUrl), {
      method: "POST",
      headers: {
        origin: context.origin,
        "x-stoa-protocol": String(PROTOCOL_MAJOR),
        "content-type": "application/json",
        cookie: context.cookie,
      },
      body: JSON.stringify(mutation),
    });
    if (!response.ok) {
      throw new Error(`POST /api/mutations: ${response.status} ${await response.text()}`);
    }
    const receipt = (await response.json()) as MutationReceipt;
    if (receipt.status !== "applied" && receipt.status !== "duplicate") {
      throw new Error(`Seed mutation ${command.type}: ${JSON.stringify(receipt)}`);
    }
  };

  const createWorkspace = async (name: string, firstTabName: string) => {
    const workspaceId = uuid();
    const tabId = uuid();
    const paneId = uuid();
    await mutate({
      type: "workspaceCreate",
      workspaceId,
      daemonId: context.daemonId,
      name,
      tabId,
      paneId,
    });
    await mutate({
      type: "tabRename",
      tabId,
      name: firstTabName,
    });
    return {
      workspaceId,
      paneId,
      firstTab: { id: tabId, name: firstTabName, paneIds: [paneId] },
    };
  };

  const workspaces: SeededWorkspace[] = [];

  const primary = await createWorkspace("Playground", "Sandbox");
  const gitPaneId = uuid();
  await mutate({
    type: "tabSplitPane",
    tabId: primary.firstTab.id,
    paneId: primary.paneId,
    newPaneId: gitPaneId,
    axis: "horizontal",
    ratio: 5000,
    content: { type: "terminal" },
  });
  await context.openGitPane(gitPaneId);
  primary.firstTab.paneIds.push(gitPaneId);

  const notesTabId = uuid();
  const notesPaneId = uuid();
  await mutate({
    type: "tabCreate",
    workspaceId: primary.workspaceId,
    tabId: notesTabId,
    paneId: notesPaneId,
    name: "Terminal",
  });
  workspaces.push({
    id: primary.workspaceId,
    name: "Playground",
    tabs: [primary.firstTab, { id: notesTabId, name: "Terminal", paneIds: [notesPaneId] }],
  });

  if (scenario === "multi") {
    const secondary = await createWorkspace("Review", "Shell");
    const draftPaneId = uuid();
    await mutate({
      type: "tabSplitPane",
      tabId: secondary.firstTab.id,
      paneId: secondary.paneId,
      newPaneId: draftPaneId,
      axis: "vertical",
      ratio: 5000,
      content: { type: "terminal" },
    });
    secondary.firstTab.paneIds.push(draftPaneId);
    workspaces.push({
      id: secondary.workspaceId,
      name: "Review",
      tabs: [secondary.firstTab],
    });
  }

  const invite = await context.invite("device");
  const collaboratorInvite = scenario === "multi" ? await context.invite("daemon") : undefined;

  return {
    scenario,
    daemonId: context.daemonId,
    workspaces,
    invite,
    ...(collaboratorInvite ? { collaboratorInvite } : {}),
  };
}

/** Seeds a Playground directory using its Daemon credentials and `urls.json` (or explicit webUrl). */
export async function seedPlayground(
  root: string,
  scenario: SeedScenario,
  webUrl?: string,
): Promise<SeedResult> {
  const config = JSON.parse(readFileSync(join(root, "daemon/config/config.json"), "utf8")) as {
    serverUrl: string;
    daemonId: string;
  };
  const origin =
    webUrl ??
    (JSON.parse(readFileSync(join(root, "urls.json"), "utf8")) as { webUrl: string }).webUrl;
  const owner = await seedDevice(config.serverUrl, origin, config.daemonId, playgroundInvite(root));
  const sandboxPath = realpathSync(join(root, "sandbox"));
  const daemonRoot = realpathSync(join(root, "daemon"));
  const result = await seedPlaygroundWithApi(scenario, {
    serverUrl: config.serverUrl,
    origin,
    daemonId: config.daemonId,
    ...owner,
    async openGitPane(paneId) {
      const git = Bun.spawn([join(import.meta.dir, "../../target/debug/stoa"), "git"], {
        cwd: sandboxPath,
        env: { ...process.env, STOA_DAEMON_ROOT: daemonRoot, STOA_PANE_ID: paneId },
        stderr: "pipe",
        stdout: "ignore",
      });
      const [exit, stderr] = await Promise.all([git.exited, new Response(git.stderr).text()]);
      if (exit !== 0) throw new Error(`Playground Git Pane failed: ${stderr.trim()}`);
    },
  });
  writeFileSync(join(root, "seed.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

if (import.meta.main) {
  const root = process.argv[2];
  const rawScenario = process.argv[3] ?? "workspace";
  if (!root) {
    console.error("Usage: bun tooling/playground/seed.ts <playground root> [workspace|multi]");
    process.exit(2);
  }
  const scenario = parseSeedScenario(rawScenario);
  const result = await seedPlayground(root, scenario);
  console.log(JSON.stringify(result, null, 2));
}
