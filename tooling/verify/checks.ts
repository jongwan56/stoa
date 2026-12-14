/** How long a check takes: seconds, a test suite's tens of seconds, or minutes. */
export type Cost = "fast" | "test" | "slow";

/** Checks in one lane run one after another; the lanes run side by side. */
export const lanes = ["script", "cargo", "docker", "browser"] as const;
export type Lane = (typeof lanes)[number];

export interface Check {
  id: string;
  /** What a pass means, for the plan. */
  title: string;
  commands: string[][];
  env?: Record<string, string>;
  /** A change to a path matching one of these calls for the check. */
  inputs: string[];
  cost: Cost;
  lane: Lane;
  /** For a slow check: what it costs and when it is worth running. */
  note?: string;
  /** Whether the check depends on installed `node_modules` dependencies. */
  needsJsDeps?: boolean;
  /** Whether the check compares against `--base` (invalidates cache when base advances). */
  usesBase?: boolean;
  /** Host platforms able to run this check; omitted means every platform. */
  platforms?: readonly NodeJS.Platform[];
}

/** Changes to tool versions or the verifier itself re-check every fast and test check. */
export const globalTriggers = ["mise.toml", "tooling/verify/**"];

const script = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json,jsonc,css}";
const rust = [
  "distribution/**",
  "apps/server/**",
  "apps/daemon/**",
  "crates/**",
  "tests/integration/**",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
];
const dependencies = ["package.json", "bun.lock", "patches/**"];
const telemetryPolicy = "crates/telemetry/export-attributes.json";
/** Daemon vectors the Web tests read; the Server image copies them into its Web build. */
const webSharedVectors = "apps/daemon/src/e2e/*.json";
const webVocabularyAssets = [
  "apps/desktop/start/**",
  "apps/desktop/src-tauri/ko.lproj/**",
  "apps/android/android/app/src/main/res/values*/strings.xml",
];
const webVocabularyRust = [
  "apps/daemon/src/**/*.rs",
  "apps/server/src/**/*.rs",
  "apps/desktop/src-tauri/src/**/*.rs",
  // The macOS shell's Objective-C, whose Korean words the vocabulary test also reads.
  "apps/desktop/src-tauri/src/**/*.m",
];
const webWindowToneAssets = [
  "DESIGN.md",
  "apps/desktop/src-tauri/src/main_window.rs",
  "apps/android/android/app/src/main/res/values*/colors.xml",
];
const agentCode = ["packages/agent-core/**", "packages/agent-protocol/**"];
const view = ["packages/view/**", "tsconfig.json", ...dependencies];
/** Inputs to local Web type-checking and Vitest unit tests. */
const web = [
  "apps/web/**",
  "crates/text/resources/**",
  telemetryPolicy,
  webSharedVectors,
  ...agentCode,
  "packages/view/**",
  "tooling/agent/**",
  "third_party/**",
  "tsconfig.json",
  ...dependencies,
];
/** Container build boundary inputs that warrant validating Web tests inside the Server Docker image. */
const webImageBoundary = [
  "Dockerfile",
  "crates/text/resources/**",
  telemetryPolicy,
  webSharedVectors,
  ...webVocabularyAssets,
  ...webWindowToneAssets,
  ".dockerignore",
  "apps/web/package.json",
  "packages/*/package.json",
  "tooling/agent/**",
  "third_party/**",
  ...dependencies,
];
const toolVersionFiles = [
  "mise.toml",
  "package.json",
  "biome.json",
  "rust-toolchain.toml",
  "Cargo.toml",
  "Dockerfile",
  "ops/*.Dockerfile",
];
const cargoEnv = { CARGO_INCREMENTAL: "0" };
const vitest = (packageName: string, config: string) => [
  "node",
  `packages/${packageName}/node_modules/vitest/vitest.mjs`,
  "run",
  "--config",
  config,
];

/** Every check `mise run verify` can run, in the order a lane runs them. */
export const checks: Check[] = [
  {
    id: "distribution",
    title: "Official distribution values live only in the distribution config",
    commands: [["bun", "tooling/distribution.ts"]],
    inputs: [
      "distribution/**",
      "apps/**",
      "crates/**",
      "packages/**",
      "scripts/**",
      "tooling/**",
      ".github/**",
    ],
    cost: "fast",
    lane: "script",
    needsJsDeps: false,
  },
  {
    id: "licenses",
    title: "The third-party notices are current and every shipped component's license is allowed",
    commands: [["bun", "tooling/licenses.ts", "--check"]],
    inputs: [
      "Cargo.lock",
      "**/Cargo.toml",
      "bun.lock",
      "**/package.json",
      "apps/android/android/**/*.gradle",
      "apps/android/android/runtime-dependencies.txt",
      "distribution/**",
      "apps/web/src/assets/fonts/*.txt",
      "apps/web/src/assets/provider-logos/**",
      "third_party/**",
      "tooling/licenses.ts",
      "THIRD_PARTY_NOTICES.md",
      // Stoa's own license, which every artifact's notices carry verbatim.
      "LICENSE",
    ],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "tool-versions",
    title: "Tool versions across manifests and Dockerfiles agree with mise.toml",
    commands: [["bun", "tooling/verify/tool-versions.ts"]],
    inputs: toolVersionFiles,
    cost: "fast",
    lane: "script",
    needsJsDeps: false,
  },
  {
    id: "migrations",
    title:
      "SQL migrations are immutable, ordered after base and additive-only unless annotated or squashed into one baseline",
    commands: [["bun", "tooling/verify/migrations.ts"]],
    inputs: [
      "apps/server/migrations/**",
      "apps/daemon/migrations/**",
      "tooling/verify/migrations.ts",
    ],
    cost: "fast",
    lane: "script",
    needsJsDeps: false,
    usesBase: true,
  },
  {
    id: "image-web-sources",
    title:
      "The Server image's Web build copies every file the Web source imports from outside apps/web",
    commands: [["bun", "tooling/verify/web-image-sources.ts"]],
    inputs: ["Dockerfile", "apps/web/src/**", "apps/web/vite.config.ts"],
    cost: "fast",
    lane: "script",
    needsJsDeps: false,
  },
  {
    id: "test-markers",
    title: "No skipped, isolated or unexplained ignored tests",
    commands: [["bun", "tooling/verify/test-markers.ts"]],
    inputs: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx}", "**/*.rs"],
    cost: "fast",
    lane: "script",
    needsJsDeps: false,
  },
  {
    id: "format",
    title: "Biome formatting",
    commands: [["bun", "run", "format:check"]],
    inputs: [script, "biome.json"],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "lint",
    title: "Biome lint",
    commands: [["bun", "run", "lint"]],
    inputs: [script, "biome.json"],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "agent-core-boundary",
    title: "Agent core imports nothing from the apps",
    commands: [["bun", "run", "agent:check"]],
    inputs: [...agentCode, "tooling/agent/**"],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "brand",
    title: "Generated icons match the brand sources",
    commands: [["bun", "run", "brand:check"]],
    inputs: [
      "tooling/brand/**",
      "design-system/**",
      "apps/web/src/assets/brand/**",
      "apps/web/public/**",
      "apps/desktop/src-tauri/icons/**",
      "apps/android/android/app/src/main/res/**",
    ],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "web-types",
    title: "Web and Agent UI type check",
    commands: [["bun", "run", "--filter", "@stoa/web", "check"]],
    inputs: web,
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "view-types",
    title: "Stoa view runtime type check, tests included",
    commands: [["bun", "run", "--filter", "@stoa/view", "check"]],
    inputs: view,
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "agent-protocol-types",
    title: "Agent protocol type check, tests included",
    commands: [["bun", "run", "--filter", "@stoa/agent-protocol", "check"]],
    inputs: ["packages/agent-protocol/**", "tsconfig.json", ...dependencies],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "agent-core-types",
    title: "Agent core type check as the Web bundles it, tests included",
    commands: [["bun", "run", "--filter", "@stoa/agent-core", "check"]],
    inputs: [...agentCode, "tsconfig.json", ...dependencies],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "tooling-types",
    title: "Repository tooling scripts and browser tests type check",
    commands: [["bun", "run", "tooling:check"]],
    inputs: ["tooling/**", "tsconfig.json", ...dependencies],
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "protocol",
    title: "Generated protocol schemas and types match crates/protocol",
    commands: [["bun", "run", "protocol:check"]],
    inputs: [
      "crates/protocol/**",
      "crates/domain/**",
      "schemas/**",
      "tooling/protocol-codegen/**",
      "apps/web/src/generated/**",
    ],
    cost: "fast",
    lane: "cargo",
    needsJsDeps: true,
  },
  {
    id: "rust-format",
    title: "rustfmt",
    commands: [["cargo", "fmt", "--all", "--check"]],
    inputs: ["**/*.rs", "rustfmt.toml", "rust-toolchain.toml"],
    cost: "fast",
    lane: "cargo",
    needsJsDeps: false,
  },
  {
    id: "clippy",
    title: "Clippy on the workspace without Desktop",
    commands: [
      [
        "cargo",
        "clippy",
        "--workspace",
        "--exclude",
        "stoa-desktop",
        "--all-targets",
        "--all-features",
        "--",
        "-D",
        "warnings",
      ],
    ],
    env: cargoEnv,
    inputs: rust,
    cost: "fast",
    lane: "cargo",
    needsJsDeps: false,
  },
  {
    id: "view-tests",
    title: "Stoa view runtime tests",
    commands: [vitest("view", "packages/view/vitest.config.ts")],
    inputs: view,
    cost: "fast",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "web-tests",
    title: "Web unit tests (local Vitest)",
    commands: [["bun", "run", "--filter", "@stoa/web", "test"]],
    inputs: [...web, ...webVocabularyAssets, ...webVocabularyRust, ...webWindowToneAssets],
    cost: "test",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "web-demo",
    title:
      "The static demo opens in Chromium with no Server and shows its Panes; production has none of it",
    commands: [["bun", "test", "tooling/demo"]],
    inputs: [...web, "tooling/demo/**"],
    cost: "test",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "agent-ui-tests",
    title: "Agent core logic and conversation tests",
    commands: [vitest("agent-core", "tooling/agent/ui-tests.config.mts")],
    inputs: [
      ...agentCode,
      "tooling/agent/**",
      "apps/web/vite.config.ts",
      "apps/web/vitest.config.ts",
      "apps/web/src/test-platform.ts",
      ...dependencies,
    ],
    cost: "test",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "tooling-tests",
    title: "Release scripts and repository tooling tests",
    commands: [
      [
        "bun",
        "test",
        "tooling/desktop-build.test.ts",
        "tooling/distribution.test.ts",
        "tooling/dockerfile.test.ts",
        "tooling/playground/seed.test.ts",
        "tooling/verify",
      ],
      ["python3", "-B", "scripts/test-release-daemon.py"],
    ],
    inputs: [
      ".githooks/**",
      // The CI verify wrapper and the release workflows the scripts' tests read.
      ".github/**",
      "scripts/**",
      "tooling/desktop-build.ts",
      "tooling/desktop-build.test.ts",
      "tooling/distribution.ts",
      "tooling/distribution.test.ts",
      // The Dockerfile test reads the workspace, the Server image build, the Server's settings
      // and the Compose file that passes them.
      "tooling/dockerfile.test.ts",
      "Dockerfile",
      "compose.yaml",
      "apps/server/src/config.rs",
      "Cargo.toml",
      "**/Cargo.toml",
      "tooling/playground/**",
      "tooling/verify/**",
    ],
    cost: "test",
    lane: "script",
    needsJsDeps: true,
  },
  {
    id: "rust-tests",
    title: "Rust tests for the workspace without Desktop",
    commands: [["cargo", "test", "--workspace", "--exclude", "stoa-desktop", "--all-features"]],
    // The Daemon's tests pin the Agent Host's generation to a fingerprint of what the Host runs.
    inputs: [...rust, "docs/operations/telemetry.md", "schemas/**"],
    cost: "test",
    lane: "cargo",
    needsJsDeps: false,
  },
  {
    id: "desktop-check",
    title: "Desktop Rust check and unit tests",
    commands: [
      ["bun", "run", "--filter", "@stoa/desktop", "check"],
      ["bun", "run", "--filter", "@stoa/desktop", "test"],
    ],
    inputs: [
      "apps/desktop/src-tauri/**",
      "apps/desktop/start/**",
      "apps/desktop/package.json",
      "distribution/**",
    ],
    cost: "test",
    lane: "cargo",
    needsJsDeps: false,
    platforms: ["darwin", "win32"],
  },
  {
    id: "agent-ui-browser",
    title: "Agent Pane in headless Chromium on desktop, tablet and phone",
    commands: [["bun", "tooling/agent-ui-browser/run.ts", "tooling/agent-ui-browser"]],
    inputs: [
      "apps/web/src/agent/**",
      "apps/web/src/components/agent-fixture*",
      "packages/agent-core/**",
      "tooling/agent-ui-browser/**",
    ],
    cost: "slow",
    lane: "browser",
    needsJsDeps: true,
    // Its touch scrolling, long presses and text-fitting layouts hold in headless Chromium on
    // macOS; on Linux they do not, so it runs on macOS only.
    platforms: ["darwin"],
    // The files follow what the user does across the Pane (menus, sheets, tooltips), not source
    // areas, and every one renders the whole Pane, so no source path picks a subset of them.
    note: "about nine minutes on four workers; worth it for shared Agent Pane layout or interactions across flows; use the affected fixture or browser test for a local change",
  },
  {
    id: "daemon-windows-lint",
    title: "Clippy on the Daemon for Windows, in Docker",
    commands: [["scripts/lint-daemon-windows.sh"]],
    inputs: ["apps/daemon/**", "crates/**", "Cargo.lock"],
    cost: "slow",
    lane: "docker",
    needsJsDeps: false,
    note: "a local build skips the Daemon's Windows code, which the release lints before publication; worth it for a change to platform-specific Daemon code",
  },
  {
    id: "web-image-deps",
    title: "Frozen install using the Server image's workspace manifests",
    commands: [["docker", "build", "--output", "type=cacheonly", "--target", "web-deps", "."]],
    inputs: ["apps/android/package.json", "apps/desktop/package.json"],
    cost: "test",
    lane: "docker",
    needsJsDeps: false,
  },
  {
    id: "web-image-tests",
    title: "Web tests as the Server image runs them",
    commands: [
      ["docker", "build", "--output", "type=cacheonly", "--target", "web-validation", "."],
    ],
    inputs: webImageBoundary,
    cost: "test",
    lane: "docker",
    needsJsDeps: false,
  },
];

// Contributor documentation inside otherwise checked source and dependency trees.
// Other Markdown can be a fixture, a bundled asset or an input to a check.
export const referenceReadmes = new Set([
  "apps/web/src/assets/fonts/README.md",
  "design-system/stoa/brand/README.md",
  "patches/README.md",
  "third_party/emscripten/README.md",
  "third_party/nerd-fonts/README.md",
]);

/** Changes that need no check: documents and files no tool reads. */
export const unchecked = [
  "**/*.md",
  "docs/**",
  ".gitignore",
  ".gitattributes",
  ".ignore",
  ".env.example",
  "third_party/*/NOTICE",
];
