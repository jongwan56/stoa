import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATION_DIRS = ["apps/server/migrations", "apps/daemon/migrations"] as const;

const MIGRATION_FILE = /^(\d+)_[a-z0-9_]+\.sql$/;
const BASELINE_FILE = /^0001_[a-z0-9_]+\.sql$/;
const BASELINE_MARKER = /^--\s*baseline:\s*\S/;
const ALLOW_DESTRUCTIVE = /^--\s*allow-destructive:\s*\S/m;
const DESTRUCTIVE_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "DROP TABLE", regex: /\bDROP\s+TABLE\b/i },
  { label: "DROP COLUMN", regex: /\bDROP\s+COLUMN\b/i },
  { label: "ALTER TABLE ... RENAME TO", regex: /\bALTER\s+TABLE\b[^;]*\bRENAME\s+TO\b/i },
  { label: "ALTER TABLE ... RENAME COLUMN", regex: /\bALTER\s+TABLE\b[^;]*\bRENAME\s+COLUMN\b/i },
];

export interface MigrationFile {
  name: string;
  sql: string;
  /** Raw bytes read from disk; defaults to UTF-8 encoding of `sql` for unit tests. */
  bytes?: Buffer;
}

/** Computes the Git blob SHA-1 hash for a file's raw bytes. */
export function gitBlobSha1(content: string | Buffer): string {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** Strips SQL line (`--`) and block (`/* ... *\/`) comments while keeping single-quoted literals. */
export function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  let inSingleQuote = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function migrationNumber(name: string): number | null {
  const match = name.match(MIGRATION_FILE);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

/**
 * A squash replaces every base migration of a directory with one new `0001_*.sql` whose first line
 * is `-- baseline: <reason>`. Existing databases are rewritten to that baseline by hand before the
 * squashed binary opens them, so the usual immutability rules do not apply to it.
 */
function isBaselineSquash(
  currentFiles: readonly MigrationFile[],
  baseBlobs: ReadonlyMap<string, string>,
): boolean {
  const [only] = currentFiles;
  return (
    baseBlobs.size > 0 &&
    currentFiles.length === 1 &&
    only !== undefined &&
    !baseBlobs.has(only.name) &&
    BASELINE_FILE.test(only.name) &&
    BASELINE_MARKER.test(only.sql.split("\n", 1)[0] ?? "")
  );
}

/**
 * Checks a migration directory for:
 * 1. Immutability of existing base migrations (no deletions, renames or in-place edits), unless
 *    the directory is a baseline squash (`isBaselineSquash`).
 * 2. Valid `NNNN_name.sql` naming and no duplicate numeric versions.
 * 3. Any migration added since `baseBlobs` sorts strictly after the highest version in `baseBlobs`.
 * 4. Any migration added since `baseBlobs` is additive-only unless explicitly annotated with
 *    `-- allow-destructive: <reason>` (for a follow-up cleanup after no running binary uses the old shape).
 */
export function checkMigrationDirectory(
  directory: string,
  currentFiles: readonly MigrationFile[],
  baseBlobs: ReadonlyMap<string, string>,
): string[] {
  if (isBaselineSquash(currentFiles, baseBlobs)) return [];
  const problems: string[] = [];
  const currentByName = new Map(currentFiles.map((file) => [file.name, file]));
  let highestBase = 0;
  for (const name of [...baseBlobs.keys()].sort()) {
    const number = migrationNumber(name);
    if (number !== null && number > highestBase) highestBase = number;
    if (!currentByName.has(name)) {
      problems.push(
        `${directory}/${name}: migration present on base was deleted or renamed; removing or renaming an applied migration breaks sqlx checksums`,
      );
    }
  }

  const ordered = [...currentFiles].sort((a, b) => {
    const aBase = baseBlobs.has(a.name) ? 0 : 1;
    const bBase = baseBlobs.has(b.name) ? 0 : 1;
    return aBase - bBase || a.name.localeCompare(b.name);
  });
  const seenNumbers = new Map<number, string>();
  for (const file of ordered) {
    const number = migrationNumber(file.name);
    if (number === null) {
      problems.push(
        `${directory}/${file.name}: migration filenames must match NNNN_snake_case.sql`,
      );
      continue;
    }
    const existing = seenNumbers.get(number);
    if (existing) {
      problems.push(
        `${directory}/${file.name}: duplicate migration number ${number} (already used by ${existing}); renumber after the highest migration on origin/main`,
      );
    } else {
      seenNumbers.set(number, file.name);
    }

    const baseBlob = baseBlobs.get(file.name);
    if (baseBlob !== undefined) {
      if (gitBlobSha1(file.bytes ?? file.sql) !== baseBlob) {
        problems.push(
          `${directory}/${file.name}: existing migration was modified; editing an applied migration causes sqlx VersionMismatch on startup — add a new numbered migration instead`,
        );
      }
      continue;
    }

    if (highestBase > 0 && number <= highestBase) {
      problems.push(
        `${directory}/${file.name}: new migration number ${number} must be greater than the latest base migration (${highestBase}); renumber it so concurrent branches do not collide`,
      );
    }

    if (!ALLOW_DESTRUCTIVE.test(file.sql)) {
      const activeSql = stripSqlComments(file.sql);
      for (const pattern of DESTRUCTIVE_PATTERNS) {
        if (pattern.regex.test(activeSql)) {
          problems.push(
            `${directory}/${file.name}: destructive statement (${pattern.label}) drops or renames existing schema in place; keep migrations additive, or if no running binary needs the old shape add \`-- allow-destructive: <reason>\` in a separate follow-up migration`,
          );
        }
      }
    }
  }

  return problems;
}

function gitBaseMigrations(root: string, base: string, directory: string): Map<string, string> {
  const result = spawnSync("git", ["ls-tree", base, `${directory}/`], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git ls-tree ${base} ${directory}/: ${result.stderr.trim()}`);
  }
  const blobs = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const [meta, filePath] = line.split("\t");
    if (!meta || !filePath) continue;
    const [, type, blob] = meta.split(" ");
    if (type !== "blob" || !blob) continue;
    const name = path.basename(filePath);
    if (name.endsWith(".sql")) blobs.set(name, blob);
  }
  return blobs;
}

function readCurrentMigrations(root: string, directory: string): MigrationFile[] {
  const fullDir = path.join(root, directory);
  if (!existsSync(fullDir)) return [];
  return readdirSync(fullDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      const bytes = readFileSync(path.join(fullDir, name));
      return { name, sql: bytes.toString("utf8"), bytes };
    });
}

export function checkRepoMigrations(root: string, base: string): string[] {
  const problems: string[] = [];
  for (const directory of MIGRATION_DIRS) {
    const current = readCurrentMigrations(root, directory);
    const baseBlobs = gitBaseMigrations(root, base, directory);
    problems.push(...checkMigrationDirectory(directory, current, baseBlobs));
  }
  return problems;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const baseIndex = args.indexOf("--base");
  const base =
    baseIndex >= 0
      ? (args[baseIndex + 1] ?? "origin/main")
      : (process.env.STOA_VERIFY_BASE ?? "origin/main");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const problems = checkRepoMigrations(root, base);
  if (problems.length) {
    console.error(
      `Migration lint failed:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    process.exit(1);
  }
  console.log(`Migrations valid against ${base}.`);
}
