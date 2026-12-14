import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cacheDirectory,
  computeCheckKey,
  listRepoFiles,
  readCachedPass,
  readCommitConfirmation,
  writeCachedPass,
  writeCommitConfirmation,
} from "./cache";
import { type Check, type Lane, lanes } from "./checks";
import { plan, platformSupported } from "./plan";
import { type DeclaredTools, runtimeToolProblems } from "./tool-versions";

const usage = `Run the checks that cover what this worktree changed.

  mise run verify [options] [path ...]

The change is every commit, staged or unstaged edit and untracked file that origin/main does not
have. Naming paths checks those instead. Passing results are cached locally by file contents.

  --fast            only the checks that take seconds
  --slow            also the slow checks the change calls for
  --all             as if every file changed
  --list            show what would run and run nothing
  --json            print the plan as JSON and run nothing
  --serial          run one check at a time instead of one per lane
  --lane <lane>     only the checks of one lane: ${lanes.join(", ")}
  --platform <os>   plan as on another platform: darwin, linux or win32 (with --json or --list)
  --no-cache        ignore cached passes and re-run selected checks
  --verbose         print every passing and cached check line
  --confirm <ref>   confirm that every required check for <ref> already passed
  --base <ref>      compare with this ref or commit instead of origin/main`;

/** The platforms `--platform` can plan for. */
const platforms: readonly NodeJS.Platform[] = ["darwin", "linux", "win32"];

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

function gitOptional(root: string, ...args: string[]): string | null {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

const lines = (text: string) => text.split("\n").filter(Boolean);

/** Paths that differ from the point where this worktree left `base`, with untracked files. */
function changedFiles(root: string, base: string): string[] {
  const start = git(root, "merge-base", "HEAD", base).trim();
  return [
    ...new Set([
      ...lines(git(root, "diff", "--name-only", "--no-renames", start)),
      ...lines(git(root, "ls-files", "--others", "--exclude-standard")),
    ]),
  ].sort();
}

function isCleanWorktree(root: string): boolean {
  return git(root, "status", "--porcelain", "--untracked-files=normal").trim().length === 0;
}

interface Result {
  check: Check;
  passed: boolean;
  cached: boolean;
  seconds: number;
  log?: string;
}

function execute(
  root: string,
  command: string[],
  check: Check,
  extraEnv: Record<string, string>,
  log: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const output = createWriteStream(log, { flags: "a" });
    output.write(`$ ${command.join(" ")}\n`);
    const child = spawn(command[0] as string, command.slice(1), {
      cwd: root,
      env: { ...process.env, ...check.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(output, { end: false });
    child.stderr.pipe(output, { end: false });
    child.on("error", (error) => {
      output.end(`${error.message}\n`, () => resolve(false));
    });
    child.on("close", (code) => {
      output.end(() => resolve(code === 0));
    });
  });
}

async function runCheck(
  root: string,
  check: Check,
  extraEnv: Record<string, string>,
  logs: string,
): Promise<Result> {
  const log = path.join(logs, `${check.id}.log`);
  const started = performance.now();
  let passed = true;
  for (const command of check.commands) {
    passed = await execute(root, command, check, extraEnv, log);
    if (!passed) break;
  }
  return { check, passed, cached: false, seconds: (performance.now() - started) / 1000, log };
}

function reportFailure(result: Result) {
  const { check, seconds } = result;
  console.log(`  FAIL  ${check.id.padEnd(22)} ${seconds.toFixed(1)}s`);
  if (!result.log) return;
  const tail = readFileSync(result.log, "utf8").trimEnd().split("\n").slice(-40);
  for (const line of tail) console.log(`        ${line}`);
  console.log(`        full output: ${result.log}`);
}

function reportVerbose(result: Result) {
  if (!result.passed) {
    reportFailure(result);
    return;
  }
  const tag = result.cached ? "cache" : "pass ";
  const timing = result.cached ? "0.0s" : `${result.seconds.toFixed(1)}s`;
  console.log(`  ${tag} ${result.check.id.padEnd(22)} ${timing}`);
}

function requiredToolsFor(checks: readonly Check[]): Set<keyof DeclaredTools> {
  const tools = new Set<keyof DeclaredTools>(["bun"]);
  for (const check of checks) {
    if (check.lane === "cargo") tools.add("rust");
    if (check.needsJsDeps) tools.add("node");
  }
  return tools;
}

/** Computes a content hash of JS lockfile and patch files that govern `node_modules`. */
export function computeJsDependencyHash(root: string): string {
  const hash = createHash("sha256");
  hash.update("bun.lock\0");
  hash.update(readFileSync(path.join(root, "bun.lock")));
  hash.update("\0");
  const patchesDir = path.join(root, "patches");
  if (existsSync(patchesDir)) {
    const patchFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          patchFiles.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    };
    walk(patchesDir);
    patchFiles.sort();
    for (const rel of patchFiles) {
      hash.update(`file:${rel}\0`);
      hash.update(readFileSync(path.join(root, rel)));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function ensureJsDependencies(root: string): void {
  const stampFile = path.join(root, "node_modules/.stoa-bun-lock.sha256");
  const lockHash = computeJsDependencyHash(root);
  if (
    existsSync(path.join(root, "node_modules")) &&
    existsSync(stampFile) &&
    readFileSync(stampFile, "utf8").trim() === lockHash
  ) {
    return;
  }
  const install = spawnSync(process.execPath, ["install", "--frozen-lockfile"], {
    cwd: root,
    stdio: "inherit",
  });
  if (install.status !== 0) throw new Error("verify: dependency installation failed");
  writeFileSync(stampFile, `${lockHash}\n`);
}

function parse(args: string[]) {
  const options = {
    fast: false,
    slow: false,
    all: false,
    list: false,
    json: false,
    serial: false,
    noCache: false,
    verbose: false,
    confirm: "",
    base: "origin/main",
    lane: undefined as Lane | undefined,
    platform: undefined as NodeJS.Platform | undefined,
  };
  const paths: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--fast") options.fast = true;
    else if (arg === "--slow") options.slow = true;
    else if (arg === "--all") options.all = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--serial") options.serial = true;
    else if (arg === "--no-cache") options.noCache = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--confirm") options.confirm = args[++index] ?? "";
    else if (arg === "--base") options.base = args[++index] ?? "";
    else if (arg === "--lane") {
      const lane = args[++index] ?? "";
      if (!lanes.includes(lane as Lane)) {
        console.error(`verify: --lane needs one of ${lanes.join(", ")}`);
        process.exit(2);
      }
      options.lane = lane as Lane;
    } else if (arg === "--platform") {
      const platform = args[++index] ?? "";
      if (!platforms.includes(platform as NodeJS.Platform)) {
        console.error(`verify: --platform needs one of ${platforms.join(", ")}`);
        process.exit(2);
      }
      options.platform = platform as NodeJS.Platform;
    } else if (arg === "--help" || arg === "-h") {
      console.log(usage);
      process.exit(0);
    } else if (arg.startsWith("-")) {
      console.error(`verify: unknown option ${arg}\n\n${usage}`);
      process.exit(2);
    } else paths.push(arg);
  }
  if (!options.base) {
    console.error("verify: --base needs a ref");
    process.exit(2);
  }
  if (options.platform && !options.json && !options.list) {
    console.error("verify: --platform only plans; pass --json or --list");
    process.exit(2);
  }
  return { options, paths };
}

const describe = (check: Check) => `${check.id.padEnd(22)} ${check.title}`;

function runtimeIdentity(tools: DeclaredTools): Record<string, string> {
  return {
    bun: tools.bun,
    node: tools.node,
    rust: tools.rust,
    platform: process.platform,
    arch: process.arch,
  };
}

function missingCachedChecks(
  root: string,
  cacheDir: string,
  requiredChecks: readonly Check[],
  baseSha: string,
): string[] | null {
  const { tools, problems } = runtimeToolProblems(root, requiredToolsFor(requiredChecks));
  if (problems.length > 0) return null;
  const repoFiles = listRepoFiles(root);
  const identity = runtimeIdentity(tools);
  const missing: string[] = [];
  for (const check of requiredChecks) {
    const key = computeCheckKey(root, check, repoFiles, identity, baseSha);
    if (!readCachedPass(cacheDir, check.id, key)) missing.push(check.id);
  }
  return missing;
}

function handleConfirm(root: string, ref: string, base: string): void {
  const commit = git(root, "rev-parse", "--verify", `${ref}^{commit}`).trim();
  const baseSha = git(root, "rev-parse", "--verify", `${base}^{commit}`).trim();
  const start = git(root, "merge-base", commit, baseSha).trim();
  const cacheDir = cacheDirectory(root);
  const recorded = readCommitConfirmation(cacheDir, commit);
  const head = git(root, "rev-parse", "HEAD").trim();

  if (start === commit) {
    const allChecks = plan([], { all: true }).run;
    const allIds = allChecks.map((check) => check.id);
    if (recorded && allIds.every((id) => recorded.checks.includes(id))) {
      console.log(
        `verify: confirmed ${commit.slice(0, 12)} (all ${allIds.length} checks verified at ${recorded.passedAt})`,
      );
      return;
    }
    if (recorded && recorded.base === base && recorded.baseSha !== commit) {
      const recordedStart = gitOptional(root, "merge-base", commit, recorded.baseSha);
      if (recordedStart && recordedStart !== commit) {
        const changed = lines(
          git(root, "diff", "--name-only", "--no-renames", recordedStart, commit),
        );
        const requiredIds = plan(changed).run.map((check) => check.id);
        if (requiredIds.every((id) => recorded.checks.includes(id))) {
          console.log(
            `verify: confirmed ${commit.slice(0, 12)} (${requiredIds.length} checks verified against prior ${base} ${recorded.baseSha.slice(0, 12)} at ${recorded.passedAt})`,
          );
          return;
        }
      }
    }
    if (head === commit && isCleanWorktree(root)) {
      const missing = missingCachedChecks(root, cacheDir, allChecks, baseSha);
      if (missing && missing.length === 0) {
        writeCommitConfirmation(cacheDir, {
          commit,
          base,
          baseSha,
          passedAt: new Date().toISOString(),
          checks: allIds,
        });
        console.log(
          `verify: confirmed ${commit.slice(0, 12)} (all ${allIds.length} checks matched content cache)`,
        );
        return;
      }
    }
    console.error(
      `verify: commit ${commit.slice(0, 12)} is already on ${base} and has no recorded verification\nPass --base <previous-commit-or-tag> to confirm a specific range, or run \`mise run verify --all\`.`,
    );
    process.exit(1);
  }

  const changed = lines(git(root, "diff", "--name-only", "--no-renames", start, commit));
  const planned = plan(changed);
  if (planned.run.length === 0) {
    console.log(`verify: confirmed ${commit.slice(0, 12)} (no checks required)`);
    return;
  }

  const requiredIds = planned.run.map((check) => check.id);
  if (
    recorded &&
    requiredIds.every((id) => recorded.checks.includes(id)) &&
    (!planned.run.some((check) => check.usesBase) || recorded.baseSha === baseSha)
  ) {
    console.log(
      `verify: confirmed ${commit.slice(0, 12)} (${requiredIds.length} checks verified at ${recorded.passedAt})`,
    );
    return;
  }

  if (head === commit && isCleanWorktree(root)) {
    const missing = missingCachedChecks(root, cacheDir, planned.run, baseSha);
    if (missing) {
      if (missing.length === 0) {
        writeCommitConfirmation(cacheDir, {
          commit,
          base,
          baseSha,
          passedAt: new Date().toISOString(),
          checks: requiredIds,
        });
        console.log(
          `verify: confirmed ${commit.slice(0, 12)} (${requiredIds.length} checks matched content cache)`,
        );
        return;
      }
      console.error(
        `verify: commit ${commit.slice(0, 12)} has unverified checks: ${missing.join(", ")}\nRun \`mise run verify\` before releasing.`,
      );
      process.exit(1);
    }
  }

  console.error(
    `verify: no verified record for commit ${commit.slice(0, 12)} (needs: ${requiredIds.join(", ")})\nCheck out ${commit.slice(0, 12)} and run \`mise run verify\` before releasing.`,
  );
  process.exit(1);
}

async function main() {
  const { options, paths } = parse(process.argv.slice(2));
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();

  if (options.confirm) {
    handleConfirm(root, options.confirm, options.base);
    return;
  }

  const changed = paths.length
    ? paths.map((file) => path.relative(root, path.resolve(file)))
    : options.all
      ? []
      : changedFiles(root, options.base);
  const planned = plan(changed, options);

  if (options.json) {
    const ids = (list: Check[]) => list.map((check) => check.id);
    const lanes = [...new Set(planned.run.map((check) => check.lane))];
    const { uncovered } = planned;
    console.log(
      JSON.stringify({ run: ids(planned.run), leftOut: ids(planned.leftOut), lanes, uncovered }),
    );
    return;
  }

  const scope = options.all
    ? "every check"
    : `${changed.length} changed ${changed.length === 1 ? "file" : "files"}${paths.length ? "" : ` against ${options.base}`}`;

  if (options.list) {
    console.log(`verify: ${scope}`);
    for (const check of planned.run) console.log(`  run   ${describe(check)}`);
    if (planned.run.length === 0) console.log("  nothing to run");
  } else if (planned.run.length === 0) {
    if (!options.fast && !options.lane && paths.length === 0 && isCleanWorktree(root)) {
      const baseSha = git(root, "rev-parse", "--verify", `${options.base}^{commit}`).trim();
      const head = git(root, "rev-parse", "HEAD").trim();
      if (baseSha !== head || options.all) {
        writeCommitConfirmation(cacheDirectory(root), {
          commit: head,
          base: options.base,
          baseSha,
          passedAt: new Date().toISOString(),
          checks: [],
        });
      }
    }
    console.log(`verify: ok (nothing to run — ${scope})`);
  } else {
    const { tools, problems } = runtimeToolProblems(root, requiredToolsFor(planned.run));
    if (problems.length) {
      console.error(
        `verify: wrong tool version:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
      );
      process.exit(1);
    }

    const startedAll = performance.now();
    const cacheDir = cacheDirectory(root);
    const repoFiles = listRepoFiles(root);
    const baseSha = git(root, "rev-parse", "--verify", `${options.base}^{commit}`).trim();
    const identity = runtimeIdentity(tools);

    const keys = new Map<string, string>();
    const cachedResults: Result[] = [];
    const toRun: Check[] = [];
    for (const check of planned.run) {
      const key = computeCheckKey(root, check, repoFiles, identity, baseSha);
      keys.set(check.id, key);
      const hit = options.noCache ? null : readCachedPass(cacheDir, check.id, key);
      if (hit) {
        const result: Result = { check, passed: true, cached: true, seconds: 0 };
        cachedResults.push(result);
        if (options.verbose) reportVerbose(result);
      } else {
        toRun.push(check);
      }
    }

    if (toRun.some((check) => check.needsJsDeps)) {
      ensureJsDependencies(root);
    }

    const extraEnv = { STOA_VERIFY_BASE: options.base };
    let executedResults: Result[] = [];
    if (toRun.length > 0) {
      const logs = mkdtempSync(path.join(tmpdir(), "stoa-verify-"));
      const lanes = new Map<string, Check[]>();
      for (const check of toRun) {
        const lane = options.serial ? "serial" : check.lane;
        lanes.set(lane, [...(lanes.get(lane) ?? []), check]);
      }
      executedResults = (
        await Promise.all(
          [...lanes.values()].map(async (lane) => {
            const done: Result[] = [];
            for (const check of lane) {
              const result = await runCheck(root, check, extraEnv, logs);
              if (result.passed) {
                const key = keys.get(check.id);
                if (key) writeCachedPass(cacheDir, check.id, key, result.seconds);
              }
              if (options.verbose) reportVerbose(result);
              else if (!result.passed) reportFailure(result);
              done.push(result);
            }
            return done;
          }),
        )
      ).flat();
    }

    const allResults = [...cachedResults, ...executedResults];
    const failed = allResults.filter((result) => !result.passed);
    const passedFresh = executedResults.filter((result) => result.passed).length;
    const totalSeconds = ((performance.now() - startedAll) / 1000).toFixed(1);

    if (failed.length > 0) {
      console.log(
        `verify: FAIL (${failed.length} failed, ${passedFresh} passed, ${cachedResults.length} cached, ${totalSeconds}s — ${scope})`,
      );
      process.exitCode = 1;
    } else {
      if (!options.fast && !options.lane && paths.length === 0 && isCleanWorktree(root)) {
        const head = git(root, "rev-parse", "HEAD").trim();
        if (baseSha !== head || options.all) {
          writeCommitConfirmation(cacheDir, {
            commit: head,
            base: options.base,
            baseSha,
            passedAt: new Date().toISOString(),
            checks: planned.run.map((check) => check.id),
          });
        }
      }
      console.log(
        `verify: ok (${passedFresh} passed, ${cachedResults.length} cached, ${totalSeconds}s — ${scope})`,
      );
    }
  }

  for (const check of planned.leftOut) {
    const why = !platformSupported(check, options.platform)
      ? `unsupported host platform (${options.platform ?? process.platform}; requires ${check.platforms?.join("/")})`
      : check.cost === "slow"
        ? `slow: ${check.note}`
        : "a test suite, left out by --fast";
    console.log(`  left  ${describe(check)}\n        ${why}`);
  }
  if (planned.uncovered.length) {
    const shown = planned.uncovered.slice(0, 8);
    const more = planned.uncovered.length - shown.length;
    console.log(`  no check covers: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
  }
}

if (import.meta.main) {
  await main();
}
