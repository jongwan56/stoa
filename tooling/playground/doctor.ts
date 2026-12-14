/**
 * Read-only local environment health check for Stoa development and browser QA.
 * Run `mise run doctor` before blaming a change when local setup or tools misbehave.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import {
  readRepoVersionInputs,
  runtimeToolProblems,
  versionAgreementProblems,
} from "../verify/tool-versions";

interface CheckResult {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

function run(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8" });
}

export function runDoctor(root: string): CheckResult[] {
  const results: CheckResult[] = [];

  // 1. Active tool versions vs mise.toml
  const runtime = runtimeToolProblems(root);
  if (runtime.problems.length === 0) {
    results.push({
      name: "tools",
      status: "ok",
      detail: `bun ${runtime.tools.bun}, node ${runtime.tools.node}, rust ${runtime.tools.rust}`,
    });
  } else {
    results.push({
      name: "tools",
      status: "fail",
      detail: runtime.problems.join("; "),
    });
  }

  // 2. Declared tool version agreement across manifests & Dockerfiles
  const drift = versionAgreementProblems(readRepoVersionInputs(root));
  results.push(
    drift.length === 0
      ? {
          name: "manifests",
          status: "ok",
          detail: "Dockerfiles and manifests agree with mise.toml",
        }
      : { name: "manifests", status: "fail", detail: drift.join("; ") },
  );

  // 3. Git hooks configured
  const hooks = run("git", ["config", "--get", "core.hooksPath"], root);
  const hooksPath = hooks.status === 0 ? hooks.stdout.trim() : "";
  results.push(
    hooksPath === ".githooks"
      ? { name: "git-hooks", status: "ok", detail: "core.hooksPath=.githooks" }
      : {
          name: "git-hooks",
          status: "warn",
          detail: `core.hooksPath is ${hooksPath || "unset"}; run \`mise run setup\` to enable .githooks`,
        },
  );

  // 4. JS dependencies installed and matching bun.lock
  const nodeModules = path.join(root, "node_modules");
  const stamp = path.join(nodeModules, ".stoa-bun-lock.sha256");
  const lockHash = createHash("sha256")
    .update(readFileSync(path.join(root, "bun.lock")))
    .digest("hex");
  if (!existsSync(nodeModules)) {
    results.push({
      name: "js-deps",
      status: "fail",
      detail: "node_modules missing; run `mise run setup`",
    });
  } else if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() !== lockHash) {
    results.push({
      name: "js-deps",
      status: "warn",
      detail: "node_modules lockfile stamp differs from bun.lock; run `mise run setup`",
    });
  } else {
    results.push({ name: "js-deps", status: "ok", detail: "node_modules present" });
  }

  // 5. Playwright Chromium availability for local browser QA
  const chromePath = chromium.executablePath();
  results.push(
    existsSync(chromePath)
      ? { name: "chromium", status: "ok", detail: chromePath }
      : {
          name: "chromium",
          status: "warn",
          detail: "Playwright Chromium missing; run `bunx playwright-core install chromium`",
        },
  );

  // 6. Docker availability (needed for container image checks and Windows Daemon lint)
  const docker = run("docker", ["info", "--format", "{{.ServerVersion}}"], root);
  results.push(
    docker.status === 0
      ? { name: "docker", status: "ok", detail: `Docker ${docker.stdout.trim()}` }
      : {
          name: "docker",
          status: "warn",
          detail: "Docker daemon unavailable (only required for image checks and Windows lint)",
        },
  );

  // 7. Installed Stoa Daemon (read-only status if installed)
  const stoa = run("stoa", ["daemon", "status"], root);
  if (stoa.error) {
    results.push({ name: "installed-daemon", status: "ok", detail: "not installed on PATH" });
  } else if (stoa.status === 0) {
    const firstLine = stoa.stdout.trim().split("\n")[0] ?? "running";
    results.push({ name: "installed-daemon", status: "ok", detail: firstLine });
  } else {
    results.push({
      name: "installed-daemon",
      status: "warn",
      detail: stoa.stderr.trim() || "installed `stoa daemon status` exited nonzero",
    });
  }

  return results;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const results = runDoctor(root);
  for (const item of results) {
    const tag = item.status === "ok" ? "  ok  " : item.status === "warn" ? " warn " : " FAIL ";
    console.log(`${tag} ${item.name.padEnd(18)} ${item.detail}`);
  }
  if (results.some((item) => item.status === "fail")) {
    process.exit(1);
  }
}
