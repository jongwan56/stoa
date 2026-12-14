import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function initTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "stoa-hook-test-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  return dir;
}

test("git hooks are executable and have valid bash syntax", () => {
  for (const name of ["pre-commit", "pre-push"]) {
    const hook = path.join(root, ".githooks", name);
    const mode = statSync(hook).mode;
    expect(mode & 0o111).toBeGreaterThan(0);
    const syntax = spawnSync("bash", ["-n", hook], { encoding: "utf8" });
    expect(syntax.status).toBe(0);
  }
});

test("pre-push skips tag-only and delete-only pushes", () => {
  const hook = path.join(root, ".githooks/pre-push");
  const tagPush = spawnSync(hook, ["origin", "https://example.invalid/repo.git"], {
    cwd: root,
    input:
      "refs/tags/server-v0.2.999 1111111111111111111111111111111111111111 refs/tags/server-v0.2.999 0000000000000000000000000000000000000000\n",
    encoding: "utf8",
  });
  expect(tagPush.status).toBe(0);

  const deletePush = spawnSync(hook, ["origin", "https://example.invalid/repo.git"], {
    cwd: root,
    input:
      "(delete) 0000000000000000000000000000000000000000 refs/heads/old-branch 1111111111111111111111111111111111111111\n",
    encoding: "utf8",
  });
  expect(deletePush.status).toBe(0);
});

test("pre-commit formats staged Rust via stdin without modifying unstaged child modules", () => {
  const dir = initTempRepo();
  try {
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/child.rs"), "pub fn child(){let x=1;let _=x;}\n");
    writeFileSync(path.join(dir, "src/lib.rs"), "mod child;\npub fn parent(){child::child();}\n");
    git(dir, "add", "src/child.rs", "src/lib.rs");
    git(dir, "commit", "-m", "initial");

    // Leave child.rs unformatted and unstaged; stage only lib.rs.
    writeFileSync(path.join(dir, "src/child.rs"), "pub fn child(){let y=2;let _=y;}\n");
    writeFileSync(
      path.join(dir, "src/lib.rs"),
      "mod child;\npub fn parent(){let a=1;let _=a;child::child();}\n",
    );
    git(dir, "add", "src/lib.rs");

    const hook = path.join(root, ".githooks/pre-commit");
    const result = spawnSync(hook, [], { cwd: dir, encoding: "utf8" });
    expect(result.status).toBe(0);
    // lib.rs was formatted and restaged.
    expect(readFileSync(path.join(dir, "src/lib.rs"), "utf8")).toContain("let a = 1;");
    // Unstaged child.rs must remain completely untouched by rustfmt.
    expect(readFileSync(path.join(dir, "src/child.rs"), "utf8")).toBe(
      "pub fn child(){let y=2;let _=y;}\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-commit checks staged index of partially staged Rust files", () => {
  const dir = initTempRepo();
  try {
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/lib.rs"), "pub fn a() {}\n");
    git(dir, "add", "src/lib.rs");
    git(dir, "commit", "-m", "initial");

    // Stage an unformatted version, then fix only the working tree (leaving staged blob unformatted).
    writeFileSync(path.join(dir, "src/lib.rs"), "pub fn a(){let x=1;let _=x;}\n");
    git(dir, "add", "src/lib.rs");
    writeFileSync(
      path.join(dir, "src/lib.rs"),
      "pub fn a() {\n    let x = 1;\n    let _ = x;\n}\n",
    );

    const hook = path.join(root, ".githooks/pre-commit");
    const result = spawnSync(hook, [], { cwd: dir, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("partially staged Rust file needs formatting");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-push refuses to verify working tree when dirty and checks pushed oid instead of HEAD", () => {
  const dir = initTempRepo();
  try {
    mkdirSync(path.join(dir, "tooling/verify"), { recursive: true });
    copyFileSync(path.join(root, "mise.toml"), path.join(dir, "mise.toml"));
    for (const file of ["index.ts", "cache.ts", "checks.ts", "plan.ts", "tool-versions.ts"]) {
      copyFileSync(path.join(root, "tooling/verify", file), path.join(dir, "tooling/verify", file));
    }
    mkdirSync(path.join(dir, "apps/server/src"), { recursive: true });
    writeFileSync(path.join(dir, "apps/server/src/lib.rs"), "pub fn a() {}\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "base");
    const baseSha = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/main", baseSha);

    // Commit an unverified Rust change, then dirty the working tree.
    writeFileSync(path.join(dir, "apps/server/src/lib.rs"), "pub fn a() { let _ = 1; }\n");
    git(dir, "add", "apps/server/src/lib.rs");
    git(dir, "commit", "-m", "unverified");
    const headSha = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "apps/server/src/lib.rs"), "pub fn a() {}\n");

    const hook = path.join(root, ".githooks/pre-push");
    const result = spawnSync(hook, ["origin", "https://example.invalid/repo.git"], {
      cwd: dir,
      input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n`,
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("worktree has uncommitted changes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CI runs verify with its run's scope as whole arguments", () => {
  const repo = initTempRepo();
  try {
    const commit = (message: string) => {
      git(repo, "commit", "--allow-empty", "-m", message);
      return git(repo, "rev-parse", "HEAD");
    };
    const before = commit("before");
    commit("pushed");
    git(repo, "checkout", "-q", "--orphan", "rewritten");
    const rewritten = commit("rewritten");
    git(repo, "checkout", "-q", "main");
    // A stand-in for bun that prints each argument it gets on a line.
    const bin = path.join(repo, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "bun"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const run = (event: string, base: string) =>
      spawnSync("bash", [path.join(root, ".github/actions/verify/verify.sh"), "--json"], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: event,
          STOA_CI_BASE: base,
        },
      });
    const verified = (event: string, base: string) => {
      const result = run(event, base);
      expect(result.status).toBe(0);
      return result.stdout.trimEnd().split("\n");
    };
    const verify = ["tooling/verify/index.ts", "--json"];
    expect(verified("pull_request", "origin/a b*")).toEqual([...verify, "--base", "origin/a b*"]);
    expect(verified("push", before)).toEqual([...verify, "--all", "--base", before]);
    expect(verified("push", "0".repeat(40))).toEqual([...verify, "--all"]);
    // A force push leaves main before the push outside the checkout's history.
    for (const [base, error] of [
      [rewritten, "main was force-pushed"],
      ["", "STOA_CI_BASE is empty"],
    ] as const) {
      const result = run("push", base);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(error);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
