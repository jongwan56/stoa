/**
 * A one-time invitation from a Playground's development Daemon. Run directly for a fresh link
 * while the Playground runs: `bun tooling/playground/invite.ts <playground root>`.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface PlaygroundInvite {
  code: string;
  url: string;
  expiresAt: string;
}

export function playgroundInvite(root: string): PlaygroundInvite {
  const binary = fileURLToPath(new URL("../../target/debug/stoa", import.meta.url));
  const pair = spawnSync(binary, ["daemon", "pair"], {
    encoding: "utf8",
    env: { ...process.env, STOA_DAEMON_ROOT: join(root, "daemon") },
  });
  if (pair.error) throw pair.error;
  if (pair.status !== 0) throw new Error(`Playground invitation failed: ${pair.stderr.trim()}`);
  const link = pair.stdout.split("\n").find((line) => /^https?:\/\//.test(line));
  const expiresAt = /expires at (\S+)\./.exec(pair.stdout)?.[1];
  if (!link || !expiresAt)
    throw new Error("Playground invitation did not return a link and expiry");
  const url = new URL(link);
  const match = /^\/pair\/([^/]+)$/.exec(url.pathname);
  if (!match?.[1] || !url.hash)
    throw new Error("Playground invitation is missing its code or fragment");
  return { code: match[1], url: url.toString(), expiresAt };
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) {
    console.error("Usage: bun tooling/playground/invite.ts <playground root>");
    process.exit(2);
  }
  const invite = playgroundInvite(root);
  console.log(`${invite.url}\n(once, until ${invite.expiresAt})`);
}
