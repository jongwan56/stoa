import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JS_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const JS_SKIP_MARKER =
  /\b(?:(?:it|test|describe)\.(skip|only|todo|fixme)(?:\.each)?\s*\(|(?:it|test|describe)\.(skipIf\s*\(\s*true\s*\)|runIf\s*\(\s*false\s*\))|(xit|fit|xtest|ftest|xdescribe|fdescribe)(?:\.each)?\s*\()/g;
const RUST_BARE_IGNORE = /#\[\s*ignore\s*\]/g;
const RUST_CFG_ATTR_BARE_IGNORE = /#\[\s*cfg_attr\s*\([^[\]]*,\s*ignore\s*\)\s*\]/g;

/** Removes `//` trailing comments outside double-quoted strings on one line. */
function stripTrailingLineComment(line: string): string {
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Finds forbidden skip/isolation/unexplained ignore markers in one source file. */
export function testMarkerProblemsForFile(file: string, content: string): string[] {
  const problems: string[] = [];
  if (JS_TEST_FILE.test(file)) {
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? "";
      // Ignore comments and string literals on lines that do not invoke a test marker directly.
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      for (const match of line.matchAll(JS_SKIP_MARKER)) {
        const marker = match[1]
          ? `.${match[1]}(`
          : match[2]
            ? `.${match[2].replace(/\s+/g, "")}`
            : `${match[3]}(`;
        problems.push(
          `${file}:${index + 1}: forbidden \`${marker}\` test marker; fix or delete the test instead of skipping or isolating it`,
        );
      }
    }
  } else if (file.endsWith(".rs")) {
    const stripped = content
      .split("\n")
      .map((line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return "";
        return stripTrailingLineComment(line);
      })
      .join("\n");
    for (const regex of [RUST_BARE_IGNORE, RUST_CFG_ATTR_BARE_IGNORE]) {
      for (const match of stripped.matchAll(regex)) {
        const offset = match.index ?? 0;
        const lineNumber = stripped.slice(0, offset).split("\n").length;
        problems.push(
          `${file}:${lineNumber}: bare \`${match[0]}\` without a reason; fix the test or explain why it requires opt-in via \`#[ignore = "..."]\``,
        );
      }
    }
  }
  return problems;
}

function repoTestFiles(root: string): string[] {
  const listed = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8" },
  );
  if (listed.status !== 0) throw new Error(`git ls-files: ${listed.stderr.trim()}`);
  return listed.stdout
    .split("\0")
    .filter(
      (file) =>
        file.length > 0 &&
        file !== "tooling/verify/test-markers.test.ts" &&
        (JS_TEST_FILE.test(file) || file.endsWith(".rs")) &&
        existsSync(path.join(root, file)),
    )
    .sort();
}

export function checkRepoTestMarkers(root: string): string[] {
  const problems: string[] = [];
  for (const file of repoTestFiles(root)) {
    problems.push(...testMarkerProblemsForFile(file, readFileSync(path.join(root, file), "utf8")));
  }
  return problems;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const problems = checkRepoTestMarkers(root);
  if (problems.length) {
    console.error(
      `Forbidden test markers found:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    process.exit(1);
  }
  console.log("No skipped, isolated or unexplained ignored tests found.");
}
