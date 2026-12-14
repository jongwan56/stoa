import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cacheDirectory,
  computeCheckKey,
  readCachedPass,
  writeCachedPass,
  writeCommitConfirmation,
} from "./cache";
import type { Check } from "./checks";
import { computeJsDependencyHash } from "./index";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

const sampleCheck: Check = {
  id: "sample",
  title: "Sample check",
  commands: [["echo", "ok"]],
  inputs: ["src/**"],
  cost: "fast",
  lane: "script",
};

test("content cache key changes when matched file bytes or runtime versions change", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stoa-verify-cache-test-"));
  try {
    const root = path.join(dir, "repo");
    const cache = path.join(dir, "cache");
    const src = path.join(root, "src");
    const unrelated = path.join(root, "docs");
    mkdirSync(src, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(path.join(src, "a.ts"), "export const x = 1;\n");
    writeFileSync(path.join(unrelated, "note.md"), "hello\n");

    const files = ["docs/note.md", "src/a.ts"];
    const runtime = { bun: "1.4.4", node: "24.19.0", rust: "1.97.1" };

    const key1 = computeCheckKey(root, sampleCheck, files, runtime);
    writeCachedPass(cache, sampleCheck.id, key1, 0.42);
    expect(readCachedPass(cache, sampleCheck.id, key1)?.seconds).toBe(0.42);

    // Editing an unrelated file keeps the exact same cache key.
    writeFileSync(path.join(unrelated, "note.md"), "changed docs\n");
    expect(computeCheckKey(root, sampleCheck, files, runtime)).toBe(key1);

    // Editing a matched file invalidates the cache key.
    writeFileSync(path.join(src, "a.ts"), "export const x = 2;\n");
    const key2 = computeCheckKey(root, sampleCheck, files, runtime);
    expect(key2).not.toBe(key1);
    expect(readCachedPass(cache, sampleCheck.id, key2)).toBeNull();

    // Changing tool versions invalidates the cache key even for identical files.
    const key3 = computeCheckKey(root, sampleCheck, files, { ...runtime, bun: "1.5.0" });
    expect(key3).not.toBe(key2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JS dependency hash invalidates when patches change even if bun.lock is unchanged", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stoa-verify-deps-hash-"));
  try {
    mkdirSync(path.join(dir, "patches"), { recursive: true });
    writeFileSync(path.join(dir, "bun.lock"), "lock-v1\n");
    writeFileSync(path.join(dir, "patches/pkg@1.0.0.patch"), "diff-v1\n");
    const hash1 = computeJsDependencyHash(dir);

    writeFileSync(path.join(dir, "patches/pkg@1.0.0.patch"), "diff-v2\n");
    const hash2 = computeJsDependencyHash(dir);
    expect(hash2).not.toBe(hash1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--confirm refuses an already-merged multi-commit tip without full range verification", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stoa-verify-confirm-"));
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    mkdirSync(path.join(dir, "tooling/verify"), { recursive: true });
    copyFileSync(path.join(repoRoot, "mise.toml"), path.join(dir, "mise.toml"));
    for (const file of ["index.ts", "cache.ts", "checks.ts", "plan.ts", "tool-versions.ts"]) {
      copyFileSync(
        path.join(repoRoot, "tooling/verify", file),
        path.join(dir, "tooling/verify", file),
      );
    }
    mkdirSync(path.join(dir, "apps/server/src"), { recursive: true });
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "apps/server/src/lib.rs"), "pub fn v1() {}\n");
    writeFileSync(path.join(dir, "docs/note.md"), "v1\n");
    git("add", ".");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // Commit 1 modifies Rust code; Commit 2 only modifies docs.
    writeFileSync(path.join(dir, "apps/server/src/lib.rs"), "pub fn v2() {}\n");
    git("add", "apps/server/src/lib.rs");
    git("commit", "-m", "rust change");

    writeFileSync(path.join(dir, "docs/note.md"), "v2\n");
    git("add", "docs/note.md");
    git("commit", "-m", "docs tip");
    const tipSha = git("rev-parse", "HEAD");

    // Advance origin/main to tip (simulating release-daemon running after fast-forward).
    git("update-ref", "refs/remotes/origin/main", tipSha);

    // Without a verification record, --confirm HEAD MUST NOT fall back to HEAD~1..HEAD (docs-only)!
    const unverified = spawnSync("bun", ["tooling/verify/index.ts", "--confirm", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(unverified.status).not.toBe(0);
    expect(unverified.stderr).toContain("already on origin/main");

    // The full range requires the Rust checks and the Web glossary test for Server source.
    const explicitBase = spawnSync(
      "bun",
      ["tooling/verify/index.ts", "--confirm", "HEAD", "--base", baseSha],
      { cwd: dir, encoding: "utf8" },
    );
    expect(explicitBase.status).not.toBe(0);
    expect(explicitBase.stderr).toContain("rust-tests");
    expect(explicitBase.stderr).toContain("web-tests");

    // Once verified against the prior origin/main (baseSha), --confirm HEAD succeeds even after origin/main advances.
    writeCommitConfirmation(cacheDirectory(dir), {
      commit: tipSha,
      base: "origin/main",
      baseSha,
      passedAt: new Date().toISOString(),
      checks: ["distribution", "test-markers", "rust-format", "clippy", "web-tests", "rust-tests"],
    });
    const confirmed = spawnSync("bun", ["tooling/verify/index.ts", "--confirm", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(confirmed.status).toBe(0);
    expect(confirmed.stdout).toContain("verified against prior origin/main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
