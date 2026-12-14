/**
 * Runs the Agent Pane browser suite: `bun tooling/agent-ui-browser/run.ts <files or directory>
 * [bun test options]`. One Web dev server serves the whole run, and `bun test --parallel` spreads
 * the files over workers that each open their own browsers against it, so the files do not each
 * start and warm a server and do not wait for one another. `STOA_AGENT_UI_WORKERS` sets the
 * number of workers, and `STOA_AGENT_UI_RETRY` how many times a failed test runs again.
 */
import { spawn } from "node:child_process";
import { startSuite, stopSuite, suiteBase } from "./harness";

const workers = process.env.STOA_AGENT_UI_WORKERS ?? "4";
const retry = process.env.STOA_AGENT_UI_RETRY;

await startSuite();
const child = spawn(
  process.execPath,
  [
    "test",
    `--parallel=${workers}`,
    "--timeout",
    "60000",
    "--preload",
    "./tooling/agent-ui-browser/setup.ts",
    ...(retry ? [`--retry=${retry}`] : []),
    ...process.argv.slice(2),
  ],
  { stdio: "inherit", env: { ...process.env, STOA_AGENT_UI_BASE: suiteBase() } },
);
const code = await new Promise<number>((resolve) =>
  child.on("close", (status) => resolve(status ?? 1)),
);
await stopSuite();
process.exit(code);
