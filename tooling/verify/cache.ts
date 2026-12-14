import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Check, referenceReadmes } from "./checks";
import { matches } from "./plan";

const CACHE_VERSION = "v1";

export interface CacheEntry {
  id: string;
  key: string;
  passedAt: string;
  seconds: number;
}

export interface CommitConfirmation {
  commit: string;
  base: string;
  baseSha: string;
  passedAt: string;
  checks: string[];
}

/** Shared per-machine cache directory inside the repository's common `.git` directory. */
export function cacheDirectory(root: string): string {
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git rev-parse --git-common-dir: ${result.stderr.trim()}`);
  }
  const common = path.resolve(root, result.stdout.trim());
  return path.join(common, "stoa-verify-cache", CACHE_VERSION);
}

/** Lists all tracked and non-ignored untracked repository files. */
export function listRepoFiles(root: string): string[] {
  const result = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) throw new Error(`git ls-files: ${result.stderr.trim()}`);
  return result.stdout
    .split("\0")
    .filter((file) => file.length > 0 && existsSync(path.join(root, file)))
    .sort();
}

/**
 * Computes a content-based cache key for `check` from the exact bytes of every repository file
 * matching `check.inputs`, plus its command definition, environment, tool versions and (when
 * applicable) base revision.
 */
export function computeCheckKey(
  root: string,
  check: Check,
  repoFiles: readonly string[],
  runtimeIdentity: Record<string, string>,
  baseSha?: string,
): string {
  const hash = createHash("sha256");
  hash.update(`check:${check.id}\0`);
  hash.update(`commands:${JSON.stringify(check.commands)}\0`);
  hash.update(`env:${JSON.stringify(check.env ?? {})}\0`);
  hash.update(`runtime:${JSON.stringify(runtimeIdentity)}\0`);
  if (check.usesBase && baseSha) hash.update(`base:${baseSha}\0`);

  const matched = repoFiles.filter(
    (file) => !referenceReadmes.has(file) && check.inputs.some((pattern) => matches(pattern, file)),
  );
  for (const file of matched) {
    hash.update(`file:${file}\0`);
    hash.update(readFileSync(path.join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function entryPath(dir: string, checkId: string, key: string): string {
  return path.join(dir, "checks", `${checkId}-${key}.json`);
}

export function readCachedPass(dir: string, checkId: string, key: string): CacheEntry | null {
  const file = entryPath(dir, checkId, key);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CacheEntry;
    if (parsed.id === checkId && parsed.key === key) return parsed;
  } catch {
    /* ignore corrupt cache record and rerun */
  }
  return null;
}

export function writeCachedPass(dir: string, checkId: string, key: string, seconds: number): void {
  const file = entryPath(dir, checkId, key);
  mkdirSync(path.dirname(file), { recursive: true });
  const entry: CacheEntry = {
    id: checkId,
    key,
    passedAt: new Date().toISOString(),
    seconds: Math.round(seconds * 100) / 100,
  };
  writeFileSync(file, `${JSON.stringify(entry)}\n`);
}

function commitPath(dir: string, commit: string): string {
  return path.join(dir, "commits", `${commit}.json`);
}

export function readCommitConfirmation(dir: string, commit: string): CommitConfirmation | null {
  const file = commitPath(dir, commit);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CommitConfirmation;
    if (parsed.commit === commit && Array.isArray(parsed.checks)) return parsed;
  } catch {
    /* ignore corrupt commit confirmation */
  }
  return null;
}

export function writeCommitConfirmation(dir: string, record: CommitConfirmation): void {
  const file = commitPath(dir, record.commit);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record)}\n`);
}
