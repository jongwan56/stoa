/**
 * What the static demo shows: one Host with three Workspaces of sample projects, the
 * conversations of its Agent Panes in the wire shapes a Host sends, a Git repository and the
 * output of its Terminals. Everything is made up and public: example domains, generic projects
 * and no people.
 */
import type { AgentPermissionRequest } from "@stoa/agent-protocol/agent-types";
import {
  CLAUDE_AGENT,
  CODEX_AGENT,
  type FixtureConversation,
  type FixtureItem,
  timeline,
} from "../components/agent-fixture-states";
import type { BootstrapSnapshot } from "../generated/v3-bootstrap.schema";
import type { GitResult } from "../generated/protocol";
import type { Tab } from "../generated/v3-server-message.schema";

const id = (index: number) => `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`;

export const DEMO_HOST = id(1);
const HOST_NAME = "workstation.example";

const WORKSPACES = {
  api: id(10),
  dashboard: id(11),
  docs: id(12),
} as const;

const TABS = {
  rateLimit: id(20),
  upgrade: id(21),
  darkMode: id(22),
  shell: id(23),
  releaseNotes: id(24),
} as const;

export const PANES = {
  rateLimitAgent: id(30),
  apiTests: id(31),
  apiGit: id(32),
  upgradeAgent: id(33),
  darkModeAgent: id(34),
  devServer: id(35),
  shell: id(36),
  releaseNotesAgent: id(37),
} as const;

/** Where each sample project lives on the Host. */
export const PROJECTS = {
  api: "~/projects/todo-api",
  dashboard: "~/projects/web-dashboard",
  docs: "~/projects/docs-site",
} as const;

const user = (messageId: string, text: string): FixtureItem => ({
  type: "user_message",
  messageId,
  text,
});
const assistant = (messageId: string, text: string): FixtureItem => ({
  type: "assistant_message",
  messageId,
  text,
});
const shell = (callId: string, command: string, cwd: string, output: string): FixtureItem => ({
  type: "tool_call",
  callId,
  name: "Bash",
  status: "completed",
  error: null,
  detail: { type: "shell", command, cwd, output, exitCode: 0 },
});

const RATE_LIMIT_MIDDLEWARE = `import type { Request, Response, NextFunction } from "express";

interface Window {
  start: number;
  count: number;
}

/** Allows \`limit\` requests per API key in each window of \`windowMs\`. */
export function rateLimit({ windowMs, limit }: { windowMs: number; limit: number }) {
  const windows = new Map<string, Window>();
  return (request: Request, response: Response, next: NextFunction) => {
    const key = request.header("x-api-key") ?? request.ip ?? "anonymous";
    const now = Date.now();
    const current = windows.get(key);
    const window =
      current && now - current.start < windowMs ? current : { start: now, count: 0 };
    window.count += 1;
    windows.set(key, window);
    if (window.count <= limit) return next();
    const retryAfter = Math.ceil((window.start + windowMs - now) / 1000);
    response.set("Retry-After", String(retryAfter));
    response.status(429).json({ error: "Too many requests" });
  };
}
`;

const SERVER_DIFF = `--- a/src/server.ts
+++ b/src/server.ts
@@ -1,12 +1,15 @@
 import express from "express";
 import { auth } from "./middleware/auth";
+import { rateLimit } from "./middleware/rate-limit";
 import { todos } from "./routes/todos";

 export const app = express();

 app.use(express.json());
 app.get("/healthz", (_request, response) => response.send("ok"));
 app.use(auth);
+app.use(rateLimit({ windowMs: 60_000, limit: 100 }));
 app.use("/todos", todos);
`;

const TEST_OUTPUT = `
 ✓ test/todos.test.ts (18 tests) 212ms
 ✓ test/auth.test.ts (11 tests) 148ms
 ✓ test/search.test.ts (7 tests) 96ms
 ✓ test/pagination.test.ts (3 tests) 41ms
 ✓ test/rate-limit.test.ts (3 tests) 64ms

 Test Files  5 passed (5)
      Tests  42 passed (42)
   Duration  1.31s`;

const RATE_LIMIT_SUMMARY = `## Rate limiting is in place

Every request with an API key now counts against a fixed one-minute window.

| Setting | Value |
| --- | ---: |
| Window | 60 s |
| Limit | 100 requests |
| Over the limit | 429 Too Many Requests |

- Over the limit, the API answers **429** with a \`Retry-After\` header in seconds.
- \`/healthz\` stays outside the limiter, so load balancers keep working.
- Requests without a key are counted by IP address.

\`\`\`ts
app.use(rateLimit({ windowMs: 60_000, limit: 100 }));
\`\`\`

All 42 tests pass, including three new ones in \`test/rate-limit.test.ts\`. The counts live in memory, so each server instance limits on its own; a shared store would be the next step if the API runs on several instances.`;

const rateLimitConversation = (): FixtureConversation => ({
  ...conversation(CLAUDE_AGENT),
  title: "Add rate limiting to the public API",
  rows: timeline([
    [
      user(
        "rate-1",
        "Add rate limiting to the public API: 100 requests per minute per API key, and answer 429 with a Retry-After header when a client goes over.",
      ),
      assistant("rate-2", "I'll look at how requests reach the route handlers first."),
      {
        type: "tool_call",
        callId: "rate-read",
        name: "Read",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "src/server.ts",
          content:
            'import express from "express";\nimport { auth } from "./middleware/auth";\nimport { todos } from "./routes/todos";\n\nexport const app = express();\n\napp.use(express.json());\napp.get("/healthz", (_request, response) => response.send("ok"));\napp.use(auth);\napp.use("/todos", todos);\n',
        },
      },
      assistant(
        "rate-3",
        "There's no limiter yet. I'll add a small fixed-window middleware and mount it after authentication, so `/healthz` stays open.",
      ),
      {
        type: "tool_call",
        callId: "rate-write",
        name: "Write",
        status: "completed",
        error: null,
        detail: {
          type: "write",
          filePath: "src/middleware/rate-limit.ts",
          content: RATE_LIMIT_MIDDLEWARE,
        },
      },
      {
        type: "tool_call",
        callId: "rate-edit",
        name: "Edit",
        status: "completed",
        error: null,
        detail: {
          type: "edit",
          filePath: "src/server.ts",
          oldString: "app.use(auth);\n",
          newString: "app.use(auth);\napp.use(rateLimit({ windowMs: 60_000, limit: 100 }));\n",
          unifiedDiff: SERVER_DIFF,
        },
      },
      shell("rate-test", "npm test", PROJECTS.api, TEST_OUTPUT),
      assistant("rate-4", RATE_LIMIT_SUMMARY),
    ],
  ]),
});

/** The question the upgrade waits on. */
const TIME_ZONE_QUESTION: AgentPermissionRequest = {
  id: "time-zone-question",
  provider: "codex",
  kind: "question",
  name: "AskUserQuestion",
  title: "Time zones",
  input: {
    questions: [
      {
        id: "timezone",
        header: "Time zones",
        question: "Version 4 needs an explicit time zone. Which one should reports use?",
        options: [
          { label: "UTC", description: "The same on every server (recommended)" },
          { label: "Each user's time zone", description: "Read from the user's profile" },
        ],
      },
    ],
  },
};

const upgradeConversation = (): FixtureConversation => {
  const rows = timeline([
    [
      user("upgrade-1", "Upgrade date-fns to the latest major version and fix whatever breaks."),
      shell(
        "upgrade-outdated",
        "npm outdated date-fns",
        PROJECTS.api,
        "Package   Current  Wanted  Latest  Location\ndate-fns    2.30.0  2.30.0   4.1.0  node_modules/date-fns",
      ),
      assistant(
        "upgrade-2",
        "The changelog for versions 3 and 4 lists two changes that touch this project:\n\n1. Functions no longer accept strings, so `parseISO` must run first in `src/reports/format.ts`.\n2. Time zones are explicit, which changes how the weekly report groups days.\n\nBefore I change the report code, one decision:",
      ),
    ],
  ]);
  const prompt = rows[0];
  if (!prompt?.turnId || !prompt.timestamp)
    throw new Error("The upgrade conversation lost its prompt");
  return {
    ...conversation(CODEX_AGENT),
    title: "Upgrade date-fns to version 4",
    rows,
    lifecycle: "running",
    activeTurn: { turnId: prompt.turnId, startedAt: prompt.timestamp },
    pendingPermissions: [TIME_ZONE_QUESTION],
  };
};

const darkModeConversation = (): FixtureConversation => {
  const rows = timeline([
    [
      user(
        "dark-1",
        "Add a dark theme that follows the system setting, with a toggle in the header that remembers the choice.",
      ),
      {
        type: "todo",
        items: [
          { text: "Find where colors are defined", completed: true, status: "completed" },
          { text: "Add dark color tokens", completed: true, status: "completed" },
          {
            text: "Add the header toggle",
            completed: false,
            status: "in_progress",
            activeForm: "Adding the header toggle",
          },
          { text: "Check contrast in both themes", completed: false, status: "pending" },
        ],
      },
      shell(
        "dark-files",
        "rg --files src/styles",
        PROJECTS.dashboard,
        "src/styles/tokens.css\nsrc/styles/base.css\nsrc/styles/charts.css",
      ),
      {
        type: "tool_call",
        callId: "dark-edit",
        name: "Edit",
        status: "completed",
        error: null,
        detail: {
          type: "edit",
          filePath: "src/styles/tokens.css",
          oldString: "",
          newString: "",
          unifiedDiff: `--- a/src/styles/tokens.css
+++ b/src/styles/tokens.css
@@ -1,6 +1,15 @@
 :root {
   --background: #ffffff;
   --foreground: #1c1c1e;
   --accent: #2563eb;
 }
+
+:root[data-theme="dark"],
+:root:not([data-theme="light"]) {
+  @media (prefers-color-scheme: dark) {
+    --background: #121214;
+    --foreground: #ececef;
+    --accent: #60a5fa;
+  }
+}
`,
        },
      },
      assistant(
        "dark-2",
        "The dark tokens are in `src/styles/tokens.css`. Now I'm adding the toggle to `src/components/Header.tsx`.",
      ),
    ],
  ]);
  const prompt = rows[0];
  if (!prompt?.turnId || !prompt.timestamp)
    throw new Error("The dark mode conversation lost its prompt");
  return {
    ...conversation(CODEX_AGENT),
    title: "Add a dark theme to the dashboard",
    rows,
    lifecycle: "running",
    activeTurn: { turnId: prompt.turnId, startedAt: prompt.timestamp },
  };
};

const RELEASE_NOTES = `# Release 2.4

## New
- **Saved filters.** Pin a search to the sidebar and reopen it in one click.
- **CSV export** for every table, including the filters in effect.

## Improved
- Pages with long tables load about 40% faster.
- Keyboard focus is now visible on every control.

## Fixed
- Dates in exported reports no longer shift by a day in time zones west of UTC.
- The settings page keeps unsaved changes when you switch tabs.

Thanks to everyone who reported issues and reviewed pull requests for this release.`;

const releaseNotesConversation = (): FixtureConversation => ({
  ...conversation(CLAUDE_AGENT),
  title: "Draft release notes for 2.4",
  rows: timeline([
    [
      user("notes-1", "Draft release notes for 2.4 from the pull requests merged since 2.3."),
      shell(
        "notes-log",
        "git log --merges --oneline v2.3.0..HEAD",
        PROJECTS.docs,
        "4f1c2ad Merge pull request #212 from feature/saved-filters\n9b7e0c1 Merge pull request #208 from feature/csv-export\n2d5a8e3 Merge pull request #205 from fix/report-dates\n7c3f9b2 Merge pull request #203 from perf/table-rendering\n1a6d4e8 Merge pull request #199 from a11y/focus-rings",
      ),
      assistant("notes-2", RELEASE_NOTES),
    ],
  ]),
});

function conversation(agent: FixtureConversation["agent"]): FixtureConversation {
  return {
    agent,
    otherProviders: [agent === CLAUDE_AGENT ? CODEX_AGENT : CLAUDE_AGENT],
    rows: [],
    lifecycle: "idle",
    pendingPermissions: [],
    subagents: [],
    subagentRows: {},
    controls: [],
    options: {},
  };
}

/** Each Agent Pane's conversation and where its agent works. */
export const AGENTS: Record<string, { cwd: string; conversation: () => FixtureConversation }> = {
  [PANES.rateLimitAgent]: { cwd: PROJECTS.api, conversation: rateLimitConversation },
  [PANES.upgradeAgent]: { cwd: PROJECTS.api, conversation: upgradeConversation },
  [PANES.darkModeAgent]: { cwd: PROJECTS.dashboard, conversation: darkModeConversation },
  [PANES.releaseNotesAgent]: { cwd: PROJECTS.docs, conversation: releaseNotesConversation },
};

const green = (value: string) => `\x1b[32m${value}\x1b[0m`;
const dim = (value: string) => `\x1b[2m${value}\x1b[0m`;
const bold = (value: string) => `\x1b[1m${value}\x1b[0m`;

/** The prompt a demo shell shows in `directory`. */
export const shellPrompt = (directory: string) => `${green(directory)} $ `;

const lines = (...rows: string[]) => `${rows.join("\r\n")}\r\n`;

/** Each Terminal Pane's directory and what it shows when it opens. */
export const TERMINALS: Record<string, { directory: string; output: string }> = {
  [PANES.apiTests]: {
    directory: PROJECTS.api,
    output: lines(
      `${shellPrompt(PROJECTS.api)}npm test`,
      "",
      dim("> todo-api@1.8.0 test"),
      dim("> vitest run"),
      "",
      ...TEST_OUTPUT.split("\n")
        .slice(1)
        .map((row) =>
          row.startsWith(" ✓")
            ? `${green(" ✓")}${row.slice(2)}`
            : row.includes("passed")
              ? row.replace(/(\d+ passed)/, (match) => bold(green(match)))
              : row,
        ),
      "",
    ),
  },
  [PANES.devServer]: {
    directory: PROJECTS.dashboard,
    output: lines(
      `${shellPrompt(PROJECTS.dashboard)}npm run dev`,
      "",
      dim("> web-dashboard@0.9.2 dev"),
      dim("> vite"),
      "",
      `  ${bold(green("VITE v6.3.5"))}  ready in 412 ms`,
      "",
      `  ${green("➜")}  ${bold("Local")}:   http://localhost:5173/`,
      `  ${green("➜")}  ${dim("Network: use --host to expose")}`,
      "",
      `${dim("10:42:07")} ${green("[vite]")} hmr update ${dim("/src/styles/tokens.css")}`,
      `${dim("10:42:31")} ${green("[vite]")} hmr update ${dim("/src/components/Header.tsx")}`,
    ),
  },
  [PANES.shell]: {
    directory: "~",
    output: lines(
      `${shellPrompt("~")}ls projects`,
      "docs-site  todo-api  web-dashboard",
      `${shellPrompt("~")}git -C projects/todo-api status --short`,
      ` ${green("M")} README.md`,
      ` ${green("M")} src/middleware/rate-limit.ts`,
      `${green("??")} test/rate-limit.test.ts`,
    ),
  },
};

type FixturePane = Tab["panes"][string];
const agentPane = (paneId: string, provider: string): FixturePane => ({
  id: paneId,
  content: { type: "rootAgent", provider },
});
const terminalPane = (paneId: string): FixturePane => ({
  id: paneId,
  content: { type: "terminal" },
});
const leaf = (paneId: string): Tab["layout"] => ({ type: "leaf", paneId });
const split = (
  axis: "horizontal" | "vertical",
  first: Tab["layout"],
  second: Tab["layout"],
  ratio = 5000,
): Tab["layout"] => ({ type: "split", axis, ratio, first, second });
const tab = (
  tabId: string,
  workspaceId: string,
  name: string,
  layout: Tab["layout"],
  panes: FixturePane[],
): Tab => ({
  id: tabId,
  workspaceId,
  name,
  revision: 0,
  layout,
  panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
});

/** The Host's Workspaces, Tabs and Pane states when the demo opens. */
export function demoSnapshot(): BootstrapSnapshot {
  const startedAt = Date.now();
  return {
    sequence: 1,
    workspaceIndex: { revision: 0, workspaceIds: Object.values(WORKSPACES) },
    daemons: [{ id: DEMO_HOST, name: HOST_NAME, revision: 0, status: "online" }],
    workspaces: [
      {
        id: WORKSPACES.api,
        daemonId: DEMO_HOST,
        name: "todo-api",
        revision: 0,
        tabIds: [TABS.rateLimit, TABS.upgrade],
      },
      {
        id: WORKSPACES.dashboard,
        daemonId: DEMO_HOST,
        name: "web-dashboard",
        revision: 0,
        tabIds: [TABS.darkMode, TABS.shell],
      },
      {
        id: WORKSPACES.docs,
        daemonId: DEMO_HOST,
        name: "docs-site",
        revision: 0,
        tabIds: [TABS.releaseNotes],
      },
    ],
    tabs: [
      tab(
        TABS.rateLimit,
        WORKSPACES.api,
        "Rate limiting",
        split(
          "horizontal",
          leaf(PANES.rateLimitAgent),
          split("vertical", leaf(PANES.apiTests), leaf(PANES.apiGit), 4500),
          5500,
        ),
        [
          agentPane(PANES.rateLimitAgent, "claude"),
          terminalPane(PANES.apiTests),
          { id: PANES.apiGit, content: { type: "git", path: PROJECTS.api } },
        ],
      ),
      tab(TABS.upgrade, WORKSPACES.api, "date-fns upgrade", leaf(PANES.upgradeAgent), [
        agentPane(PANES.upgradeAgent, "codex"),
      ]),
      tab(
        TABS.darkMode,
        WORKSPACES.dashboard,
        "Dark theme",
        split("horizontal", leaf(PANES.darkModeAgent), leaf(PANES.devServer), 6000),
        [agentPane(PANES.darkModeAgent, "codex"), terminalPane(PANES.devServer)],
      ),
      tab(TABS.shell, WORKSPACES.dashboard, "Shell", leaf(PANES.shell), [
        terminalPane(PANES.shell),
      ]),
      tab(TABS.releaseNotes, WORKSPACES.docs, "Release notes", leaf(PANES.releaseNotesAgent), [
        agentPane(PANES.releaseNotesAgent, "claude"),
      ]),
    ],
    agentStatuses: [
      {
        paneId: PANES.rateLimitAgent,
        state: "completed",
        read: false,
        completionKey: `${PANES.rateLimitAgent}:turn-0`,
        completedAt: startedAt - 4 * 60_000,
      },
      { paneId: PANES.upgradeAgent, state: "running", pendingQuestion: true },
      { paneId: PANES.darkModeAgent, state: "running" },
      {
        paneId: PANES.releaseNotesAgent,
        state: "completed",
        read: true,
        handled: true,
        completionKey: `${PANES.releaseNotesAgent}:turn-0`,
        completedAt: startedAt - 50 * 60_000,
      },
    ],
    terminalCommands: [
      { daemonId: DEMO_HOST, commands: [{ paneId: PANES.devServer, command: "npm" }] },
    ],
    terminalDirectories: [
      {
        daemonId: DEMO_HOST,
        directories: Object.entries(TERMINALS).map(([paneId, { directory }]) => ({
          paneId,
          directory,
        })),
      },
    ],
    hostAgents: [
      {
        daemonId: DEMO_HOST,
        inventory: {
          titles: { enabled: false, agent: "codex", effort: "low" },
          agents: [
            { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
            { id: "codex", label: "Codex", enabled: true, available: true, custom: false },
          ],
        },
      },
    ],
  };
}

/** A commit ID that looks like Git's and stays the same on every visit. */
const oid = (index: number) => {
  let seed = index;
  return Array.from({ length: 40 }, () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return (seed >>> 28).toString(16);
  }).join("");
};
const COMMITS = [
  [9, [8, 7], "HEAD -> main, origin/main", "Merge pull request #48 from feature/rate-limit", 0],
  [8, [6], "", "Update CI to Node 22", 2],
  [7, [5], "feature/rate-limit", "Answer 429 with Retry-After", 3],
  [5, [6], "", "Add rate limiting middleware", 4],
  [6, [4], "tag: v1.8.0", "Fix pagination off-by-one in /todos", 26],
  [4, [3, 2], "", "Merge pull request #45 from feature/search", 50],
  [3, [1], "", "Document the authentication flow", 52],
  [2, [1], "", "Add full-text search for todos", 75],
  [1, [], "", "Initial commit", 240],
] as const;

/** The Git Pane's repository: `todo-api` with the rate limiter's changes in progress. */
export function gitWorkbench(): Extract<GitResult, { type: "workbench" }> {
  const now = Date.now();
  return {
    type: "workbench",
    commits: COMMITS.map(([index, parents, refs, subject, hoursAgo]) => ({
      oid: oid(index),
      parents: parents.map(oid),
      refs,
      subject,
      author: "Demo User",
      date: new Date(now - hoursAgo * 3_600_000).toISOString(),
    })),
    branch: "main",
    head: oid(9),
    refs: [
      { name: "main", oid: oid(9), kind: "local", current: true },
      { name: "feature/rate-limit", oid: oid(7), kind: "local", current: false },
      { name: "origin/main", oid: oid(9), kind: "remote", current: false },
      { name: "v1.8.0", oid: oid(6), kind: "tag", current: false },
    ],
    remotes: ["origin"],
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    staged: [{ path: "src/middleware/rate-limit.ts", status: "M" }],
    unstaged: [
      { path: "README.md", status: "M" },
      { path: "test/rate-limit.test.ts", status: "?" },
    ],
    hasMore: false,
  };
}

/** The diff of each changed file, whatever revision asks for it. */
export const GIT_DIFFS: Record<string, string> = {
  "src/middleware/rate-limit.ts": `diff --git a/src/middleware/rate-limit.ts b/src/middleware/rate-limit.ts
--- a/src/middleware/rate-limit.ts
+++ b/src/middleware/rate-limit.ts
@@ -18,7 +18,8 @@ export function rateLimit({ windowMs, limit }: { windowMs: number; limit: number
     if (window.count <= limit) return next();
     const retryAfter = Math.ceil((window.start + windowMs - now) / 1000);
     response.set("Retry-After", String(retryAfter));
-    response.status(429).json({ error: "Too many requests" });
+    response.status(429).json({ error: "Too many requests", retryAfter });
   };
 }
`,
  "README.md": `diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -21,6 +21,12 @@ curl -H "x-api-key: $KEY" https://api.example/todos

 Keys are issued from the dashboard under **Settings › API keys**.

+## Rate limits
+
+Each API key may make 100 requests per minute. Over the limit, the API answers
+\`429 Too Many Requests\` with a \`Retry-After\` header that says how many seconds
+to wait.
+
 ## Development
`,
  "test/rate-limit.test.ts": `diff --git a/test/rate-limit.test.ts b/test/rate-limit.test.ts
--- /dev/null
+++ b/test/rate-limit.test.ts
@@ -0,0 +1,14 @@
+import request from "supertest";
+import { expect, test } from "vitest";
+import { app } from "../src/server";
+
+test("answers 429 after 100 requests in a minute", async () => {
+  for (let index = 0; index < 100; index += 1)
+    await request(app).get("/todos").set("x-api-key", "test");
+  const response = await request(app).get("/todos").set("x-api-key", "test");
+  expect(response.status).toBe(429);
+  expect(response.headers["retry-after"]).toBeDefined();
+});
`,
};
