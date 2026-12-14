import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface DeclaredTools {
  bun: string;
  node: string;
  rust: string;
}

/** Parses `[tools]` versions from `mise.toml`, the single source of truth for tool versions. */
export function parseMiseTools(content: string): DeclaredTools {
  const section = content.match(/\[tools\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? "";
  const read = (name: keyof DeclaredTools) => {
    const version = section.match(new RegExp(`^\\s*${name}\\s*=\\s*"([^"]+)"`, "m"))?.[1];
    if (!version) throw new Error(`mise.toml: missing tools.${name}`);
    return version;
  };
  return { bun: read("bun"), node: read("node"), rust: read("rust") };
}

export interface RepoVersionInputs {
  miseToml: string;
  packageJson: string;
  biomeJson: string;
  rustToolchainToml: string;
  cargoToml: string;
  dockerfile: string;
  androidDockerfile: string;
  daemonLinuxDockerfile: string;
  daemonWindowsLintDockerfile: string;
  desktopWindowsDockerfile: string;
}

function checkPattern(
  problems: string[],
  file: string,
  content: string,
  pattern: RegExp,
  expected: string,
  label: string,
) {
  const actual = content.match(pattern)?.[1];
  if (actual !== expected) {
    problems.push(
      `${file}: ${label} is ${actual ?? "missing"}, expected ${expected} (from mise.toml)`,
    );
  }
}

/** Checks that every repository manifest and Dockerfile agrees with `mise.toml` and `package.json`. */
export function versionAgreementProblems(inputs: RepoVersionInputs): string[] {
  const tools = parseMiseTools(inputs.miseToml);
  const problems: string[] = [];
  const rustMinor = tools.rust.split(".").slice(0, 2).join(".");

  const pkg = JSON.parse(inputs.packageJson) as {
    packageManager?: string;
    devDependencies?: Record<string, string>;
  };
  if (pkg.packageManager !== `bun@${tools.bun}`) {
    problems.push(
      `package.json: packageManager is ${pkg.packageManager ?? "missing"}, expected bun@${tools.bun} (from mise.toml)`,
    );
  }
  const typesBun = pkg.devDependencies?.["@types/bun"];
  if (typesBun !== tools.bun) {
    problems.push(
      `package.json: devDependencies["@types/bun"] is ${typesBun ?? "missing"}, expected ${tools.bun} (from mise.toml)`,
    );
  }

  const biomePkg = pkg.devDependencies?.["@biomejs/biome"];
  const biome = JSON.parse(inputs.biomeJson) as { $schema?: string };
  const schemaVersion = biome.$schema?.match(/biomejs\.dev\/schemas\/([^/]+)\/schema\.json/)?.[1];
  if (!biomePkg || schemaVersion !== biomePkg) {
    problems.push(
      `biome.json: $schema version is ${schemaVersion ?? "missing"}, expected ${biomePkg ?? "missing"} (from package.json)`,
    );
  }

  checkPattern(
    problems,
    "rust-toolchain.toml",
    inputs.rustToolchainToml,
    /^\s*channel\s*=\s*"([^"]+)"/m,
    tools.rust,
    "toolchain.channel",
  );
  checkPattern(
    problems,
    "Cargo.toml",
    inputs.cargoToml,
    /^\s*rust-version\s*=\s*"([^"]+)"/m,
    rustMinor,
    "workspace.package.rust-version",
  );
  checkPattern(
    problems,
    "Dockerfile",
    inputs.dockerfile,
    /^FROM\s+oven\/bun:([0-9.]+)-/m,
    tools.bun,
    "oven/bun image version",
  );
  checkPattern(
    problems,
    "Dockerfile",
    inputs.dockerfile,
    /^FROM\s+rust:([0-9.]+)-/m,
    tools.rust,
    "rust image version",
  );
  checkPattern(
    problems,
    "Dockerfile",
    inputs.dockerfile,
    /--mount=[^\n]*\bfrom=node:([0-9.]+)-/m,
    tools.node,
    "node image version",
  );
  checkPattern(
    problems,
    "ops/android-build.Dockerfile",
    inputs.androidDockerfile,
    /^FROM\s+oven\/bun:([0-9.]+)-/m,
    tools.bun,
    "oven/bun image version",
  );
  checkPattern(
    problems,
    "ops/daemon-linux.Dockerfile",
    inputs.daemonLinuxDockerfile,
    /^FROM\s+rust:([0-9.]+)-/m,
    tools.rust,
    "rust image version",
  );
  checkPattern(
    problems,
    "ops/daemon-windows-lint.Dockerfile",
    inputs.daemonWindowsLintDockerfile,
    /^FROM\s+rust:([0-9.]+)-/m,
    tools.rust,
    "rust image version",
  );
  checkPattern(
    problems,
    "ops/desktop-windows.Dockerfile",
    inputs.desktopWindowsDockerfile,
    /^FROM\s+rust:([0-9.]+)-/m,
    tools.rust,
    "rust image version",
  );
  checkPattern(
    problems,
    "ops/desktop-windows.Dockerfile",
    inputs.desktopWindowsDockerfile,
    /^ARG\s+BUN_VERSION=([0-9.]+)/m,
    tools.bun,
    "BUN_VERSION",
  );

  return problems;
}

export function readRepoVersionInputs(root: string): RepoVersionInputs {
  const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
  return {
    miseToml: read("mise.toml"),
    packageJson: read("package.json"),
    biomeJson: read("biome.json"),
    rustToolchainToml: read("rust-toolchain.toml"),
    cargoToml: read("Cargo.toml"),
    dockerfile: read("Dockerfile"),
    androidDockerfile: read("ops/android-build.Dockerfile"),
    daemonLinuxDockerfile: read("ops/daemon-linux.Dockerfile"),
    daemonWindowsLintDockerfile: read("ops/daemon-windows-lint.Dockerfile"),
    desktopWindowsDockerfile: read("ops/desktop-windows.Dockerfile"),
  };
}

function commandVersion(command: string, args: string[], pattern: RegExp): string | null {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout.trim().match(pattern)?.[1] ?? null;
}

/** Verifies the active Bun, Node and Rust versions in PATH match `mise.toml`. */
export function runtimeToolProblems(
  root: string,
  required: ReadonlySet<keyof DeclaredTools> = new Set(["bun", "node", "rust"]),
): { tools: DeclaredTools; problems: string[] } {
  const tools = parseMiseTools(readFileSync(path.join(root, "mise.toml"), "utf8"));
  const problems: string[] = [];
  const check = (
    name: keyof DeclaredTools,
    command: string,
    args: string[],
    pattern: RegExp,
    expected: string,
  ) => {
    if (!required.has(name)) return;
    const actual = commandVersion(command, args, pattern);
    if (actual !== expected) {
      problems.push(
        `${name} is ${actual ?? "not found"}, expected ${expected} (from mise.toml); run \`mise install\` and invoke through \`mise\``,
      );
    }
  };
  check("bun", "bun", ["--version"], /^([0-9.]+)/, tools.bun);
  check("node", "node", ["--version"], /^v([0-9.]+)/, tools.node);
  check("rust", "rustc", ["--version"], /^rustc\s+([0-9.]+)/, tools.rust);
  return { tools, problems };
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const problems = [
    ...versionAgreementProblems(readRepoVersionInputs(root)),
    ...runtimeToolProblems(root).problems,
  ];
  if (problems.length) {
    console.error(
      `Tool versions are out of sync:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    process.exit(1);
  }
  const tools = parseMiseTools(readFileSync(path.join(root, "mise.toml"), "utf8"));
  console.log(`Tool versions agree (bun ${tools.bun}, node ${tools.node}, rust ${tools.rust}).`);
}
