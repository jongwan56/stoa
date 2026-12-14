import { spawnSync } from "node:child_process";
import { desktopConfig, distributionPath, readDistribution } from "./distribution";

export function firstCodeSigningIdentity(output: string) {
  return output.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"[^"]+"/m)?.[1] ?? null;
}

/** What the build changes in tauri.conf.json. That file carries the official identifier, updater
 * key and URL scheme, which another distribution replaces (distribution/README.md), and the
 * version the Desktop's files name, of which a release build may name a prerelease in `STOA_RELEASE_VERSION`
 * (scripts/release-desktop.sh). The Desktop's build.rs checks both. */
export function configOverlay(environment: Record<string, string | undefined>) {
  const version = environment.STOA_RELEASE_VERSION?.trim();
  return {
    ...(environment.STOA_DISTRIBUTION?.trim()
      ? desktopConfig(readDistribution(distributionPath(environment)))
      : {}),
    ...(version ? { version } : {}),
  };
}

function run() {
  const args = process.argv.slice(2);
  const environment = { ...process.env };
  if (
    process.platform === "darwin" &&
    !args.includes("--no-sign") &&
    !environment.APPLE_SIGNING_IDENTITY
  ) {
    const lookup = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
    });
    if (lookup.error) throw lookup.error;
    const identity = firstCodeSigningIdentity(lookup.stdout);
    if (!identity) {
      throw new Error(
        "A valid macOS code-signing identity is required so Desktop notifications keep a stable app identity. Pass --no-sign only for a package that will not be used for notification testing.",
      );
    }
    environment.APPLE_SIGNING_IDENTITY = identity;
    console.log(`Signing the macOS app with Keychain identity ${identity.slice(0, 8)}…`);
  }

  const overlay = configOverlay(environment);
  const config = Object.keys(overlay).length ? ["--config", JSON.stringify(overlay)] : [];
  // Desktop's release profile keeps debug information for Windows minidumps. On macOS that is a
  // debug map whose stabs name the builder's object files, so a macOS package drops it and keeps
  // only the symbol table.
  const runner =
    process.platform === "darwin"
      ? ["--config", 'profile.release.package.stoa-desktop.strip="debuginfo"']
      : [];
  const separator = runner.length && !args.includes("--") ? ["--"] : [];
  const build = spawnSync("tauri", ["build", ...config, ...args, ...separator, ...runner], {
    env: environment,
    stdio: "inherit",
  });
  if (build.error) throw build.error;
  process.exit(build.status ?? 1);
}

if (import.meta.main) run();
