// The Server image's Rust stage builds without the repository: it gets only what the Dockerfile
// copies. A workspace member it misses breaks `docker build` but no local check, because local
// builds see the whole tree.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
test("SQLite temporary journals use the writable database volume", () => {
  expect(dockerfile).toContain("SQLITE_TMPDIR=/var/lib/stoa ");
});

const rustStage = dockerfile.slice(
  dockerfile.indexOf(" AS rust-source"),
  dockerfile.indexOf(" AS rust-builder"),
);
const copied = [...rustStage.matchAll(/^COPY (\S+) (\S+)$/gm)].map((match) => match[1] as string);

type Metadata = {
  workspace_members: string[];
  packages: { id: string; name: string; manifest_path: string; source: string | null }[];
  resolve: {
    nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
  };
};

const metadata = JSON.parse(
  new TextDecoder().decode(
    Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--locked"], {
      cwd: root,
      stderr: "inherit",
    }).stdout,
  ),
) as Metadata;
const directory = (id: string) => {
  const manifest = metadata.packages.find((item) => item.id === id)?.manifest_path as string;
  return manifest.slice(root.length + 1, -"/Cargo.toml".length);
};

test("the Rust stage has every workspace member's manifest, for Cargo's workspace resolution", () => {
  const manifests = metadata.workspace_members.map((id) => `${directory(id)}/Cargo.toml`);
  expect(manifests.filter((manifest) => !copied.includes(manifest))).toEqual([]);
});

test("the Rust stage has the whole source of every local crate the Server builds from", () => {
  const server = metadata.packages.find((item) => item.name === "stoa-server")?.id as string;
  const local = new Set<string>();
  const visit = (id: string) => {
    if (local.has(id)) return;
    local.add(id);
    const node = metadata.resolve.nodes.find((item) => item.id === id);
    for (const dep of node?.deps ?? []) {
      const runs = dep.dep_kinds.some((kind) => kind.kind !== "dev");
      const isLocal = metadata.packages.find((item) => item.id === dep.pkg)?.source === null;
      if (runs && isLocal) visit(dep.pkg);
    }
  };
  visit(server);
  const missing = [...local].map(directory).filter((path) => !copied.includes(path));
  expect(missing).toEqual([]);
});

test("the runtime image carries the Server's third-party notices", () => {
  const runtime = dockerfile.slice(dockerfile.indexOf(" AS runtime"));
  expect(runtime).toContain(
    "COPY third_party/notices/server/THIRD_PARTY_NOTICES.md /usr/share/doc/stoa-server/THIRD_PARTY_NOTICES.md",
  );
});

test("Compose passes every Server setting the image and its mounts leave open", () => {
  const config = readFileSync(join(root, "apps/server/src/config.rs"), "utf8");
  const settings = [...config.matchAll(/env = "(STOA_[A-Z_]+)"/g)].map((match) => match[1]);
  const runtime = dockerfile.slice(dockerfile.indexOf(" AS runtime"));
  // The image sets these, and Compose mounts the release metadata at the default directory.
  const fixed = [...runtime.matchAll(/\b(STOA_[A-Z_]+)=/g)].map((match) => match[1]);
  fixed.push("STOA_RELEASE_METADATA_DIR");
  const compose = readFileSync(join(root, "compose.yaml"), "utf8");
  const passed = [...compose.matchAll(/^ {6}(STOA_[A-Z_]+): /gm)].map((match) => match[1]);
  expect(settings.length).toBeGreaterThan(10);
  expect(settings.filter((name) => !fixed.includes(name) && !passed.includes(name))).toEqual([]);
});
