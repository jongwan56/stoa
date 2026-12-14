/**
 * The distribution config: `distribution/official.json`, or the file in `distribution/` that
 * `STOA_DISTRIBUTION` names, relative to the repository root. `crates/distribution/build.rs` and the
 * Android Gradle build read the same file; see `distribution/README.md`.
 *
 * `bun tooling/distribution.ts` checks that the official values live only where the config and
 * the files that must carry them literally put them.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Distribution {
  appId: string;
  appLinkOrigin: string;
  appUrlScheme: string;
  androidSigningCertificates: string[];
  daemonReleasePublicKey: string;
  desktopSigningTeam: string;
  desktopUpdaterPublicKey: string;
  releaseRepository: string;
  serviceOrigin: string;
}

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const official = "distribution/official.json";

/**
 * A file directly in `distribution/`, the only place a distribution's files live: every build,
 * the Server image's included, resolves it alike. The other readers check the same pattern.
 */
export const chosenDistribution = /^distribution\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

export function distributionPath(env: NodeJS.ProcessEnv = process.env): string {
  const chosen = env.STOA_DISTRIBUTION?.trim() || official;
  if (!chosenDistribution.test(chosen)) {
    throw new Error(
      `STOA_DISTRIBUTION ${JSON.stringify(chosen)} must name a .json file directly in distribution/, such as distribution/mine.json`,
    );
  }
  return join(repositoryRoot, chosen);
}

export function readDistribution(path = distributionPath()): Distribution {
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Distribution>;
  for (const key of [
    "appId",
    "appLinkOrigin",
    "appUrlScheme",
    "daemonReleasePublicKey",
    "desktopSigningTeam",
    "desktopUpdaterPublicKey",
    "releaseRepository",
    "serviceOrigin",
  ] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      throw new Error(`${path}: ${key} must be a non-empty string`);
    }
  }
  if (!Array.isArray(value.androidSigningCertificates)) {
    throw new Error(`${path}: androidSigningCertificates must be a list`);
  }
  return value as Distribution;
}

/** The Tauri config the Desktop build merges over `tauri.conf.json` for this distribution. The
 * bundler registers `plugins.deep-link.desktop.schemes` with macOS and the Windows installer. */
export function desktopConfig(distribution: Distribution) {
  return {
    identifier: distribution.appId,
    plugins: {
      updater: { pubkey: distribution.desktopUpdaterPublicKey },
      "deep-link": { desktop: { schemes: [distribution.appUrlScheme] } },
    },
  };
}

/** Files that must name the official values literally, besides documentation. */
const literalHomes = [
  "distribution/",
  // Tauri reads the bundle identifier, updater key and URL scheme from here; `checkOfficial` keeps
  // them equal.
  "apps/desktop/src-tauri/tauri.conf.json",
];

/**
 * The values of a distribution that no other file may name, lowercased: files are compared without
 * case, so a certificate fingerprint also matches as bare hex.
 */
export function officialLiterals(distribution: Distribution, daemonKeyPem: string): string[] {
  const daemonKey = daemonKeyPem
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
  return [
    distribution.appId,
    new URL(distribution.appLinkOrigin).host,
    ...distribution.androidSigningCertificates.flatMap((certificate) => [
      certificate,
      certificate.replaceAll(":", ""),
    ]),
    daemonKey,
    distribution.desktopSigningTeam,
    distribution.desktopUpdaterPublicKey,
    distribution.releaseRepository,
    new URL(distribution.serviceOrigin).host,
  ].map((literal) => literal.toLowerCase());
}

export function checkOfficial(): string[] {
  const problems: string[] = [];
  const distribution = readDistribution(join(repositoryRoot, official));
  const tauri = JSON.parse(
    readFileSync(join(repositoryRoot, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
  );
  const expected = desktopConfig(distribution);
  if (tauri.identifier !== expected.identifier) {
    problems.push(`tauri.conf.json identifier is ${tauri.identifier}, not ${expected.identifier}`);
  }
  if (tauri.plugins?.updater?.pubkey !== expected.plugins.updater.pubkey) {
    problems.push("tauri.conf.json updater pubkey differs from desktopUpdaterPublicKey");
  }
  if (
    JSON.stringify(tauri.plugins?.["deep-link"]) !== JSON.stringify(expected.plugins["deep-link"])
  ) {
    problems.push("tauri.conf.json deep-link schemes differ from appUrlScheme");
  }
  const literals = officialLiterals(
    distribution,
    readFileSync(join(repositoryRoot, "distribution", distribution.daemonReleasePublicKey), "utf8"),
  );
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
    },
  );
  if (listed.status !== 0) throw new Error(`git ls-files: ${listed.stderr}`);
  for (const file of listed.stdout.split("\0")) {
    if (!file || file.endsWith(".md") || literalHomes.some((home) => file.startsWith(home))) {
      continue;
    }
    let text: string;
    try {
      text = readFileSync(join(repositoryRoot, file), "utf8").toLowerCase();
    } catch {
      continue; // Deleted in the work tree, or not a regular file.
    }
    for (const literal of literals) {
      if (text.includes(literal)) {
        problems.push(`${file} names ${literal}; read it from the distribution config`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = checkOfficial();
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log("Official distribution values live only in the distribution config.");
}
