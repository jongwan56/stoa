import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Check, checks, globalTriggers, unchecked } from "./checks";
import { matches, plan } from "./plan";

const root = fileURLToPath(new URL("../../", import.meta.url));
const ids = (list: { id: string }[]) => list.map((check) => check.id);

test("prose skips checks and the design system runs its Web tests", () => {
  const planned = plan(["docs/product.md", "AGENTS.md"]);
  expect(planned).toEqual({ run: [], leftOut: [], uncovered: [] });
  expect(ids(plan(["DESIGN.md"]).run)).toContain("web-tests");
  expect(ids(plan(["DESIGN.md"]).run)).toContain("web-image-tests");
});

test("reference READMEs under build directories add no checks, even in a mixed change", () => {
  const docs = [
    "patches/README.md",
    "apps/web/src/assets/fonts/README.md",
    "design-system/stoa/brand/README.md",
  ];
  expect(plan(docs)).toEqual({ run: [], leftOut: [], uncovered: [] });
  const patch = ["patches/@xterm%2Fxterm@6.0.0.patch"];
  expect(ids(plan(patch).run)).toContain("web-tests");
  expect(plan([...docs, ...patch])).toEqual(plan(patch));
  expect(plan([...docs, "apps/web/src/main.tsx"])).toEqual(plan(["apps/web/src/main.tsx"]));
});

test("an ordinary Web change runs fast local Web checks and tests without Docker", () => {
  const planned = plan(["apps/web/src/api.test.ts"]);
  expect(ids(planned.run)).toEqual([
    "distribution",
    "image-web-sources",
    "test-markers",
    "format",
    "lint",
    "web-types",
    "web-tests",
    "web-demo",
  ]);
  expect(planned.leftOut).toEqual([]);
  expect(planned.uncovered).toEqual([]);
});

test("Docker image Web tests run when container build boundaries change", () => {
  for (const file of ["Dockerfile", ".dockerignore", "apps/web/package.json", "package.json"]) {
    expect(ids(plan([file]).run)).toContain("web-image-tests");
    expect(ids(plan([file], { fast: true }).leftOut)).toContain("web-image-tests");
  }
  expect(ids(plan(["apps/web/src/main.tsx"]).run)).not.toContain("web-image-tests");
  expect(ids(plan(["apps/server/src/main.rs"]).run)).not.toContain("web-image-tests");
  expect(ids(plan(["apps/desktop/start/daemon-picker.html"]).run)).toContain("web-tests");
  expect(ids(plan(["apps/desktop/start/daemon-picker.html"]).run)).toContain("web-image-tests");
});

test("native manifests check the dependency stage unless Web validation already covers it", () => {
  for (const native of ["apps/android/package.json", "apps/desktop/package.json"]) {
    const nativeOnly = ids(plan([native]).run).filter((id) => id.startsWith("web-image-"));
    const mixed = ids(plan([native, "Dockerfile"]).run).filter((id) => id.startsWith("web-image-"));
    expect(nativeOnly).toEqual(["web-image-deps"]);
    expect(mixed).toEqual(["web-image-tests"]);
  }
});

test("changing tool versions or the verifier itself re-runs every fast and test check", () => {
  for (const trigger of ["mise.toml", "tooling/verify/checks.ts"]) {
    const planned = plan([trigger], { platform: "darwin" });
    expect(ids(planned.run)).toEqual(
      ids(checks.filter((check) => check.cost !== "slow" && check.id !== "web-image-deps")),
    );
    expect(planned.uncovered).toEqual([]);
  }
});

test("Desktop changes run desktop-check on macOS/Windows and report it left out on Linux", () => {
  // The Web tests check the Desktop shell's Korean literals against the UI vocabulary.
  const mac = plan(["apps/desktop/src-tauri/src/main.rs"], { platform: "darwin" });
  expect(ids(mac.run)).toEqual([
    "distribution",
    "test-markers",
    "rust-format",
    "web-tests",
    "desktop-check",
  ]);
  expect(ids(mac.leftOut)).toEqual([]);

  const linux = plan(["apps/desktop/src-tauri/src/main.rs"], { platform: "linux" });
  expect(ids(linux.run)).toEqual(["distribution", "test-markers", "rust-format", "web-tests"]);
  expect(ids(linux.leftOut)).toEqual(["desktop-check"]);
});

test("migration changes trigger the migrations lint in fast mode", () => {
  for (const file of [
    "apps/server/migrations/0033_example.sql",
    "apps/daemon/migrations/0027_example.sql",
  ]) {
    expect(ids(plan([file], { fast: true }).run)).toContain("migrations");
  }
});

test("--json prints the plan and runs nothing", () => {
  const result = spawnSync(
    "bun",
    ["tooling/verify/index.ts", "--json", "tests/integration/src/lib.rs"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    run: ["test-markers", "rust-format", "clippy", "rust-tests"],
    leftOut: [],
    lanes: ["script", "cargo"],
    uncovered: [],
  });
});

test("an integration test change runs the cargo checks, not the Web's", () => {
  const planned = plan(["tests/integration/src/lib.rs"]);
  expect(ids(planned.run)).toEqual(["test-markers", "rust-format", "clippy", "rust-tests"]);
  expect(ids(planned.leftOut)).toEqual([]);
});

test("Server and Daemon Rust sources also run the local Web vocabulary check", () => {
  for (const path of [
    "apps/server/src/hub/maintenance.rs",
    "apps/daemon/src/runtime/maintenance.rs",
  ]) {
    expect(ids(plan([path]).run)).toContain("web-tests");
  }
});

test("an Agent protocol change type-checks it, in the fast checks", () => {
  expect(ids(plan(["packages/agent-protocol/src/pane-wire.ts"], { fast: true }).run)).toContain(
    "agent-protocol-types",
  );
  expect(ids(plan(["packages/agent-core/src/a.ts"]).run)).not.toContain("agent-protocol-types");
});

test("an Agent core change, or a source its compilation reads, type-checks Agent core fast", () => {
  for (const file of [
    "packages/agent-core/src/hooks/use-archive-agent.ts",
    "packages/agent-core/src/pane-history.ts",
    "packages/agent-core/src/controller.ts",
    "packages/agent-core/tsconfig.json",
    "packages/agent-protocol/src/pane-wire.ts",
  ]) {
    expect(ids(plan([file], { fast: true }).run)).toContain("agent-core-types");
  }
  expect(ids(plan(["apps/web/src/agent/stream/row.tsx"]).run)).not.toContain("agent-core-types");
});

test("a Daemon change leaves the Windows lint to the caller", () => {
  expect(ids(plan(["apps/daemon/src/main.rs"]).leftOut)).toEqual(["daemon-windows-lint"]);
});

test("--fast keeps only the checks that take seconds", () => {
  const planned = plan(["packages/agent-core/src/a.ts"], { fast: true });
  expect(planned.run.every((check) => check.cost === "fast")).toBe(true);
  expect(ids(planned.leftOut)).toContain("agent-ui-tests");
});

test("--slow runs the slow checks the change calls for", () => {
  const planned = plan(["apps/web/src/agent/stream/row.tsx"], { slow: true });
  expect(ids(planned.run)).toContain("agent-ui-browser");
  expect(ids(planned.run)).not.toContain("daemon-windows-lint");
  expect(planned.leftOut).toEqual([]);
});

test("--all runs every fast check and test supported on the current platform", () => {
  const planned = plan([], { all: true, platform: "darwin" });
  expect(ids(planned.run)).toEqual(
    ids(checks.filter((check) => check.cost !== "slow" && check.id !== "web-image-deps")),
  );
  expect(ids(planned.leftOut)).toEqual(ids(checks.filter((check) => check.cost === "slow")));
});

test("a file no check reads is reported, not passed silently", () => {
  const planned = plan(["ops/notes.txt"]);
  expect(ids(planned.run)).toEqual([]);
  expect(planned.uncovered).toEqual(["ops/notes.txt"]);
  // Stoa's license is copied into every artifact's notices, so a change to it alone checks them.
  expect(ids(plan(["LICENSE"]).run)).toEqual(["licenses"]);
});

test("patterns match files at the root and at any depth", () => {
  expect(matches("**/*.rs", "build.rs")).toBe(true);
  expect(matches("**/*.rs", "apps/daemon/src/agent/host.rs")).toBe(true);
  expect(matches("apps/web/**", "apps/web/src/agent/a.tsx")).toBe(true);
  expect(matches("apps/web/**", "apps/webview/a.tsx")).toBe(false);
  expect(matches("third_party/*/NOTICE", "third_party/libheif/NOTICE")).toBe(true);
});

test("check ids are unique and every check has a command", () => {
  expect(new Set(ids(checks)).size).toBe(checks.length);
  for (const check of checks) {
    expect(check.commands.length).toBeGreaterThan(0);
    for (const command of check.commands) expect(command.length).toBeGreaterThan(0);
    if (check.cost === "slow") expect(check.note).toBeTruthy();
  }
});

// Exporting verification-only Docker targets without a cache-only output accumulates untagged
// images in the local image store, pinning gigabytes of BuildKit snapshots out of GC reach.
test("Docker verification builds stay cache-only and never export images", () => {
  const dockerBuilds = checks
    .flatMap((check) => check.commands.map((command) => ({ id: check.id, command })))
    .filter(
      ({ command }) =>
        command[0] === "docker" &&
        (command[1] === "build" || (command[1] === "buildx" && command[2] === "build")),
    );
  expect(dockerBuilds.length).toBeGreaterThan(0);
  for (const { id, command } of dockerBuilds) {
    const outputIndex = command.findIndex((arg) => arg === "--output" || arg === "-o");
    const outputValue =
      outputIndex >= 0
        ? command[outputIndex + 1]
        : command.find((arg) => arg.startsWith("--output="))?.slice("--output=".length);
    expect({ id, outputValue }).toEqual({ id, outputValue: "type=cacheonly" });
  }
});

// A renamed directory must not leave a check that silently never runs.
test("every input pattern names a file the repository has", () => {
  const tracked = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean);
  const optional = new Set(["rustfmt.toml"]);
  const unused = [
    ...checks.flatMap((check) => check.inputs),
    ...globalTriggers,
    ...unchecked,
  ].filter((pattern) => !optional.has(pattern) && !tracked.some((file) => matches(pattern, file)));
  expect(unused).toEqual([]);
});

// A new Cargo member or JS workspace must be covered by at least one non-format check.
test("every Cargo workspace member and JS workspace package is covered by verify checks", () => {
  const cargo = readFileSync(path.join(root, "Cargo.toml"), "utf8");
  const membersMatch = cargo.match(/members\s*=\s*\[([\s\S]*?)\]/);
  const cargoMembers = [...(membersMatch?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
    (match) => match[1] as string,
  );
  expect(cargoMembers.length).toBeGreaterThan(0);
  for (const member of cargoMembers) {
    const sample = `${member}/src/lib.rs`;
    const planned = plan([sample], { platform: "darwin" });
    const semantic = ids(planned.run).filter((id) => id !== "rust-format");
    expect(semantic.length).toBeGreaterThan(0);
  }

  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    workspaces: string[];
  };
  for (const workspace of pkg.workspaces) {
    const planned = plan([`${workspace}/package.json`], { platform: "darwin" });
    const semantic = ids(planned.run).filter((id) => id !== "format" && id !== "lint");
    expect(semantic.length).toBeGreaterThan(0);
  }
});

test("--lane keeps one lane's share of the plan, so CI can split it across machines", () => {
  const change = ["apps/daemon/src/main.rs", "Dockerfile"];
  const whole = plan(change, { slow: true, platform: "linux" });
  const byLane = ["script", "cargo", "docker"].map((lane) =>
    plan(change, { slow: true, platform: "linux", lane: lane as Check["lane"] }),
  );
  expect(byLane.flatMap((part) => ids(part.run)).sort()).toEqual(ids(whole.run).sort());
  expect(ids(byLane[2]?.run ?? [])).toEqual(["daemon-windows-lint", "web-image-tests"]);
  const desktop = ["apps/desktop/src-tauri/src/main.rs"];
  expect(ids(plan(desktop, { platform: "darwin", lane: "cargo" }).run)).toEqual([
    "rust-format",
    "desktop-check",
  ]);
});

test("--platform plans for another machine and never runs there", () => {
  const run = (...args: string[]) =>
    spawnSync("bun", ["tooling/verify/index.ts", ...args], { cwd: root, encoding: "utf8" });
  const desktop = "apps/desktop/src-tauri/src/main.rs";
  const mac = run("--json", "--platform", "darwin", "--lane", "cargo", desktop);
  expect(mac.status).toBe(0);
  expect(JSON.parse(mac.stdout)).toMatchObject({ run: ["rust-format", "desktop-check"] });
  const linux = run("--json", "--platform", "linux", "--lane", "cargo", desktop);
  expect(JSON.parse(linux.stdout)).toMatchObject({
    run: ["rust-format"],
    leftOut: ["desktop-check"],
  });
  expect(run("--platform", "darwin", desktop).status).toBe(2);
  expect(run("--json", "--lane", "gpu", desktop).status).toBe(2);
});

test("mise's test:tooling runs what the tooling-tests check runs", () => {
  const mise = readFileSync(path.join(root, "mise.toml"), "utf8");
  const section = mise.split('[tasks."test:tooling"]')[1]?.split("\n[")[0];
  const task = section && /^run = "([^"]*)"$/m.exec(section)?.[1];
  const check = checks.find((candidate) => candidate.id === "tooling-tests");
  expect(task).toBe(check?.commands.map((command) => command.join(" ")).join(" && "));
});
