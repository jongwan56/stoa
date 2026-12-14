/**
 * Disposable local playground: a fresh SQLite Server, the Vite Web dev server and a development
 * Daemon, wired together so every surface can be exercised in a browser.
 *
 * Nothing touches the installed Daemon, production Server or a persistent device. The Daemon
 * root and Server database live in one temporary directory removed on exit. The development
 * Daemon registers and invites the browser.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { type PlaygroundInvite, playgroundInvite } from "./invite";
import { parseSeedScenario, type SeedResult, seedPlayground } from "./seed";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { values: options } = parseArgs({
  options: {
    "web-port": { type: "string", default: "0" },
    "server-port": { type: "string", default: "0" },
    "no-daemon": { type: "boolean", default: false },
    "skip-build": { type: "boolean", default: false },
    seed: { type: "string" },
    keep: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

if (options.help) {
  console.log(`Usage: mise run playground [-- options]

  --web-port <port>     Vite dev server port (automatically assigned by default)
  --server-port <port>  Server API port (automatically assigned by default)
  --no-daemon           Start Server and Web only (fixture routes; nothing to register with)
  --skip-build          Reuse existing target/debug binaries
  --seed <scenario>     Populate initial Workspaces (workspace | multi)
  --keep                Keep the temporary root after exit for inspection`);
  process.exit(0);
}

const serverBin = join(repo, "target/debug/stoa-server");
const daemonBin = join(repo, "target/debug/stoa");
const children: { name: string; child: ChildProcess }[] = [];
let root: string | undefined;
let stopping = false;

function log(message: string) {
  console.log(`\x1b[36m[playground]\x1b[0m ${message}`);
}

function requestedPort(option: "web-port" | "server-port") {
  const port = Number(options[option]);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || options[option]?.trim() === "") {
    throw new Error(`invalid --${option}: ${options[option]}`);
  }
  return port;
}

function pipeLines(
  name: string,
  stream: NodeJS.ReadableStream | null,
  onLine?: (line: string) => void,
) {
  let pending = "";
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      console.log(`\x1b[2m[${name}]\x1b[0m ${line}`);
      onLine?.(stripVTControlCharacters(line));
    }
  });
}

function start(
  name: string,
  command: string,
  args: string[],
  env: Record<string, string> = {},
  cwd = repo,
) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = new Set<(line: string) => void>();
  const onLine = (line: string) => {
    for (const listener of lines) listener(line);
  };
  pipeLines(name, child.stdout, onLine);
  pipeLines(name, child.stderr, onLine);
  child.once("error", (error) => {
    log(`${name}: ${error.message}`);
    void shutdown(1);
  });
  child.once("exit", (code, signal) => {
    if (!stopping) {
      log(`${name} exited unexpectedly (${signal ?? code}); shutting down.`);
      void shutdown(1);
    }
  });
  children.push({ name, child });
  return {
    child,
    waitFor(pattern: RegExp, timeoutMs: number) {
      return new Promise<RegExpMatchArray>((done, fail) => {
        const timer = setTimeout(() => {
          lines.delete(listener);
          fail(new Error(`${name}: timed out waiting for ${pattern}`));
        }, timeoutMs);
        const listener = (line: string) => {
          const match = line.match(pattern);
          if (!match) return;
          clearTimeout(timer);
          lines.delete(listener);
          done(match);
        };
        lines.add(listener);
      });
    },
  };
}

/** A small throwaway repository so Agent and Git panes have safe content to work on. */
function createSandbox(path: string) {
  mkdirSync(join(path, "src"), { recursive: true });
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: path, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Playground",
      "-c",
      "user.email=playground@localhost",
      "commit",
      "-qm",
      message,
    );
  };
  git("init", "-q", "-b", "main");
  writeFileSync(
    join(path, "README.md"),
    "# Playground\n\nDisposable repository for Stoa design work.\n",
  );
  writeFileSync(
    join(path, "src/greeting.ts"),
    'export function greeting(name: string) {\n  return "Hello, " + name;\n}\n',
  );
  commit("Initial playground project");
  git("checkout", "-qb", "feature/tone");
  writeFileSync(
    join(path, "src/greeting.ts"),
    'export function greeting(name: string, tone = "warm") {\n  return (tone === "warm" ? "Hello, " : "Hi ") + name;\n}\n',
  );
  commit("Add greeting tone");
  git("checkout", "-q", "main");
  writeFileSync(
    join(path, "notes.md"),
    "- Try the Agent pane here\n- Uncommitted change for the Git pane\n",
  );
}

async function waitForHttp(url: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not listening yet */
    }
    await Bun.sleep(250);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  log("Stopping…");
  // The Daemon must finish session cleanup and credential revocation while the Server is up.
  const daemon = children.find((entry) => entry.name === "daemon");
  if (daemon && daemon.child.exitCode === null) {
    daemon.child.kill("SIGINT");
    await Promise.race([
      new Promise((done) => daemon.child.once("exit", done)),
      Bun.sleep(20_000).then(() => daemon.child.kill("SIGKILL")),
    ]);
  }
  for (const { child } of children.reverse()) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  await Bun.sleep(500);
  for (const { child } of children) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  if (root && !options.keep) rmSync(root, { recursive: true, force: true });
  else if (root) log(`Kept ${root}`);
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

async function main() {
  const webPort = requestedPort("web-port");
  const serverPort = requestedPort("server-port");
  const seedScenario = options.seed ? parseSeedScenario(options.seed) : undefined;
  if (seedScenario && options["no-daemon"]) {
    throw new Error("--seed requires the playground Daemon (omit --no-daemon)");
  }
  if (!options["skip-build"]) {
    const packages = ["-p", "stoa-server"];
    if (!options["no-daemon"]) packages.push("-p", "stoa-daemon");
    log(options["no-daemon"] ? "Building Server…" : "Building Server and Daemon…");
    const build = spawnSync("cargo", ["build", ...packages], {
      cwd: repo,
      stdio: "inherit",
    });
    if (build.status !== 0) throw new Error("cargo build failed");
  }

  root = mkdtempSync("/tmp/stoa-playground.");
  const databaseUrl = `sqlite://${root}/server.db`;
  const sandbox = join(root, "sandbox");
  createSandbox(sandbox);

  // The Web proxy needs the API port, and the Server needs the bound Web origin for invitations.
  // Reserve the API address while Vite binds its own socket (port 0 lets the OS choose).
  const reservation = createServer();
  await new Promise<void>((done, fail) => {
    reservation.once("error", fail).listen(serverPort, "127.0.0.1", done);
  });
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("missing Server address");
  const listen = `127.0.0.1:${address.port}`;
  const serverUrl = `http://${listen}`;
  const web = start(
    "web",
    process.execPath,
    ["run", "dev", "--port", String(webPort), "--strictPort"],
    { STOA_DEV_SERVER_URL: serverUrl },
    join(repo, "apps/web"),
  );
  const [, webUrl] = await web.waitFor(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)\//, 60_000);
  if (!webUrl) throw new Error("missing Web dev server URL");
  await new Promise<void>((done) => reservation.close(() => done()));
  const server = start("server", serverBin, ["serve"], {
    STOA_LISTEN: listen,
    STOA_DATABASE_URL: databaseUrl,
    STOA_PUBLIC_URL: webUrl,
    RUST_LOG: process.env.RUST_LOG ?? "stoa_server=info",
  });
  // The Server takes STOA_HOST_REGISTRATION from this environment. Only under `approval`, its
  // default, does the empty Server print the setup code its first Host registers with.
  const printsSetupCode = (process.env.STOA_HOST_REGISTRATION || "approval") === "approval";
  const setupCode =
    options["no-daemon"] || !printsSetupCode
      ? undefined
      : server.waitFor(/Setup code for the first Host: (\S+)/, 30_000);
  await waitForHttp(`${serverUrl}/api/healthz`, 30_000);
  await waitForHttp(`${webUrl}/api/healthz`, 60_000);

  let invite: PlaygroundInvite | undefined;
  let seeded: SeedResult | undefined;
  if (!options["no-daemon"]) {
    const code = setupCode && (await setupCode)[1];
    if (setupCode && !code) throw new Error("missing setup code");
    const daemonRoot = join(root, "daemon");
    mkdirSync(daemonRoot);
    const daemon = start("daemon", daemonBin, [
      "daemon",
      "dev",
      "--server",
      serverUrl,
      "--root",
      daemonRoot,
      ...(code ? ["--setup-code", code] : []),
    ]);
    await daemon.waitFor(/Development Daemon .* starting/, 30_000);
    if (seedScenario) {
      log(`Seeding "${seedScenario}" scenario via Server HTTP API…`);
      seeded = await seedPlayground(root, seedScenario, webUrl);
      invite = seeded.invite;
    } else {
      invite = playgroundInvite(root);
    }
  }

  writeFileSync(join(root, "urls.json"), `${JSON.stringify({ webUrl, serverUrl })}\n`);
  console.log(`
\x1b[1mStoa playground ready\x1b[0m
  App            ${webUrl}/
  Server         ${serverUrl}/
${
  invite
    ? `  Register       ${invite.url}  (once, 10 minutes)
${
  seeded?.collaboratorInvite
    ? `  Collaborator   ${seeded.collaboratorInvite.url}  (other person invite, once)
`
    : ""
}  New invitation bun tooling/playground/invite.ts ${root}
`
    : ""
}${
  seeded
    ? `  Seeded         ${seeded.scenario} (${seeded.workspaces.map((ws) => ws.name).join(", ")})
`
    : ""
}  Agent fixtures ${webUrl}/?agentFixtures
  Jobs fixtures  ${webUrl}/?jobsFixtures
  Conversation   ${webUrl}/?conversationFixtures
  Share fixtures ${webUrl}/?shareFixtures
  Access/Invites ${webUrl}/?accessFixtures
  Version notice ${webUrl}/?versionFixtures
  Root           ${root}${options.keep ? " (kept on exit)" : " (removed on exit)"}
  Sandbox repo   ${sandbox}
${
  options["no-daemon"]
    ? ""
    : `  Host           Playground (development Daemon with real Terminal and Agent hosts)

In a playground Terminal:
  cd ${sandbox}
  codex                        # turn this Terminal into a Codex Agent pane
  "$STOA_DAEMON_CLI" git       # open a Git pane for the sandbox
Agent turns use your local Codex login; nothing is sent until you submit a prompt.
`
}
Press Ctrl+C to stop. The Daemon is interrupted first so it revokes its credential.
`);
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  void shutdown(1);
});
