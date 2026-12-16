/**
 * Third-party notices for what Stoa's releases ship, and the license policy they must meet.
 *
 * `bun tooling/licenses.ts` writes `THIRD_PARTY_NOTICES.md`, which covers every release, and the
 * notices each release artifact ships, `third_party/notices/<artifact>/THIRD_PARTY_NOTICES.md`,
 * which begin with Stoa's own license, the repository's `LICENSE`;
 * `--check` fails when one of them is out of date, when a shipped component's license is outside
 * the policy below, when a component has no license text to print, or when a hand-written notice
 * no longer names the version it describes.
 *
 * Where each release carries its notices, and the corresponding source archive of the LGPL
 * libraries in the Web build: docs/operations/third-party-notices.md.
 *
 * What counts as shipped:
 * - Rust: the crates the Server, Daemon and Desktop binaries reach through normal dependency
 *   edges, on every target platform. Build scripts and their dependencies run only on the build
 *   machine and dev dependencies only in tests, so neither is followed; procedural macros are
 *   normal dependencies and stay in. Workspace members are Stoa's own.
 * - npm: the production dependencies (required peers included, optional dependencies not) of
 *   the Web app and the Android app. The Web build is what the Server image serves,
 *   Daemon releases carry for `stoa try` and the Android app bundles; the Android app's Capacitor
 *   packages also carry the native code Gradle builds. This is the declared closure, so it can
 *   list a package the bundler leaves out. A prebuilt bundle the Web serves as published (Mermaid)
 *   stands for the packages its source map names, at the versions it was built with, instead of
 *   the dependencies installed beside it. The Desktop shell loads the hosted Web and bundles only
 *   its own start pages, which import no npm package.
 * - Android: the Maven libraries Gradle resolves for the release APK's runtime classpath, from the
 *   committed list `./gradlew writeRuntimeDependencies` writes and the release build checks.
 * - Assets: fonts and libraries inside a package or the repository whose license differs from
 *   the package's own, listed in `assets` below.
 *
 * A component's license text is every LICENSE*, LICENCE*, COPYING*, UNLICENSE or NOTICE* file at
 * the top of its package (and a crate's `license-file`). A component that ships none gets the
 * standard text of a license its expression allows, when another component ships that exact text
 * (`standardTexts`); otherwise it must be listed in `withoutText` with a reason.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const notices = "THIRD_PARTY_NOTICES.md";

type Artifact = "Server" | "Daemon" | "Desktop" | "Web" | "Android";
type Ecosystem = "Rust" | "npm" | "Android" | "Asset";
const ecosystems: { id: Ecosystem; title: string }[] = [
  { id: "Rust", title: "Rust crates" },
  { id: "npm", title: "npm packages" },
  { id: "Android", title: "Android libraries" },
  { id: "Asset", title: "Bundled assets" },
];

// ---------------------------------------------------------------------------------------------
// Policy

/** Licenses any shipped component may carry. */
const allowed = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  // Fonts.
  "OFL-1.1",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "Unlicense",
  "Zlib",
  // File-level copyleft: changes to a covered file must stay MPL-2.0.
  "MPL-2.0",
  // Permissive data license (Mozilla's root certificate list).
  "CDLA-Permissive-2.0",
  // Python Software Foundation License 2.0, permissive.
  "PSF-2.0",
]);
/** Allowed licenses with file-level copyleft, marked in the summary where nothing else is chosen. */
const fileCopyleft = new Set(["MPL-2.0"]);
/** License exceptions that only widen what the license allows. */
const allowedAdditions = new Set(["LLVM-exception"]);

interface Exception {
  ecosystem: Ecosystem;
  name: string;
  /** The component's license expression exactly as the notices print it. */
  license: string;
  reason: string;
}

/**
 * The Android libraries under Google's Android Software Development Kit License rather than an
 * open-source one: Google Play services and Firebase's interop libraries, binaries without source
 * (see Components under their vendors' licenses).
 */
function googleSdkLibraries(): string[] {
  return [
    "com.google.android.gms:play-services-base",
    "com.google.android.gms:play-services-basement",
    "com.google.android.gms:play-services-cloud-messaging",
    "com.google.android.gms:play-services-stats",
    "com.google.android.gms:play-services-tasks",
    "com.google.firebase:firebase-iid-interop",
    "com.google.firebase:firebase-measurement-connector",
  ];
}

/** Components allowed under a license outside `allowed`. */
const exceptions: Exception[] = [
  ...googleSdkLibraries().map(
    (name): Exception => ({
      ecosystem: "Android",
      name,
      license: "LicenseRef-Android-SDK",
      reason:
        "a Google binary without source under the Android Software Development Kit License, which Firebase Cloud Messaging brings in (see Components under their vendors' licenses)",
    }),
  ),
  {
    ecosystem: "npm",
    name: "libheif-js",
    license: "LGPL-3.0",
    reason:
      "libheif and libde265 compiled to WASM (see Bundled assets); the Web build loads it as a separate, replaceable file and ships its notice (third_party/libheif/NOTICE) and license beside it, and the notice points to the corresponding source, published once as a release of the release repository (third_party/sources.json)",
  },
  {
    ecosystem: "npm",
    name: "elkjs",
    license: "EPL-2.0 OR GPL-3.0-or-later",
    reason:
      "distributed under EPL-2.0; Mermaid's prebuilt bundle embeds it, and the Web build ships its notice (third_party/elkjs/NOTICE), naming where its source is",
  },
  {
    ecosystem: "Asset",
    name: "libheif",
    license: "LGPL-3.0-or-later",
    reason: "inside libheif-js; see the libheif-js exception",
  },
  {
    ecosystem: "Asset",
    name: "libde265",
    license: "LGPL-3.0-or-later",
    reason: "inside libheif-js; see the libheif-js exception",
  },
  {
    ecosystem: "Asset",
    name: "Liberation Sans",
    license: "LicenseRef-Liberation-1",
    reason:
      "GPL-2.0 with a font-embedding exception; pdf.js renders PDFs that do not embed their fonts with it, and the Web build serves the license beside the fonts and its notice (third_party/liberation/NOTICE), which points to the corresponding source, published once as a release of the release repository (third_party/sources.json)",
  },
  {
    ecosystem: "Asset",
    name: "EMF for GWT",
    license: "EPL-1.0",
    reason:
      "compiled into elkjs; its notice (third_party/elkjs/emf-gwt-NOTICE) names where its source is",
  },
  {
    ecosystem: "Asset",
    name: "Eclipse Xbase runtime library",
    license: "EPL-2.0",
    reason:
      "compiled into elkjs; its notice (third_party/elkjs/xtext-NOTICE) names where its source is",
  },
  {
    ecosystem: "Asset",
    name: "Nerd Fonts glyphs",
    license: "CC-BY-4.0 AND MIT AND OFL-1.1 AND Unlicense",
    reason:
      "icon sets patched into Sarasa Term K Nerd; CC-BY-4.0 (Codicons) asks only for attribution and the license, given here",
  },
  {
    ecosystem: "Asset",
    name: "Agent provider logos",
    license: "LicenseRef-Trademark",
    reason:
      "the logos identify the sessions of each owner's agent: the marks belong to Google (Antigravity), Anthropic (Claude), OpenAI (Codex) and xAI (Grok), are not licensed with Stoa and imply no endorsement (TRADEMARKS.md); the artwork is LobeHub Icons' (MIT, see LobeHub Icons)",
  },
];

/** Components that ship no license text and have no standard text to use instead. */
const withoutText: { ecosystem: Ecosystem; name: string; reason: string }[] = [
  ...googleSdkLibraries().map((name) => ({
    ecosystem: "Android" as const,
    name,
    reason:
      "Google's license for it, the Android Software Development Kit License, is at https://developer.android.com/studio/terms",
  })),
  {
    ecosystem: "Asset",
    name: "Agent provider logos",
    reason: "trademarks, not licensed; their artwork's license is LobeHub Icons'",
  },
];

/** Components whose package.json names no SPDX expression, with the license their files state. */
const declaredLicenses: { name: string; version: string; license: string; reason: string }[] = [
  {
    name: "khroma",
    version: "2.1.0",
    license: "MIT",
    reason: "package.json has no license field; its license file is the MIT License",
  },
];

/** npm packages whose license file is not at the top of the package. */
const nestedLicenseFiles: { name: string; files: string[] }[] = [
  { name: "pretendard", files: ["dist/LICENSE.txt"] },
];

/**
 * Hand-written notices the releases ship beside a component, which must name the exact version
 * they describe (`<name> <version>`). The notices print them with the component's license.
 */
const componentNotices: { ecosystem: Ecosystem; name: string; file: string }[] = [
  { ecosystem: "npm", name: "libheif-js", file: "third_party/libheif/NOTICE" },
  { ecosystem: "npm", name: "elkjs", file: "third_party/elkjs/NOTICE" },
  { ecosystem: "Asset", name: "Liberation Sans", file: "third_party/liberation/NOTICE" },
];

/**
 * The corresponding source sets `scripts/third_party_sources.py` packs and publishes, as the
 * release `sources/<id>` of the release repository, and the hand-written notices point to.
 */
const sourcesManifest = "third_party/sources.json";

/**
 * What each source set must hold, as its README and notice promise: for the shipped component
 * (`<ecosystem> <name>`), the names of its upstream sources.
 */
const sourceSets: Record<
  string,
  { id: string; ecosystem: Ecosystem; name: string; sources: string[] }
> = {
  "libheif-js": {
    id: "libheif-js",
    ecosystem: "npm",
    name: "libheif-js",
    sources: ["libheif", "libde265", "libheif-emscripten", "libheif-js"],
  },
  "Liberation Sans": {
    id: "liberation-fonts",
    ecosystem: "Asset",
    name: "Liberation Sans",
    sources: ["liberation-fonts"],
  },
};

/**
 * Where a source set is published. The notices keep `{releaseRepository}` for the builds to put in
 * that of the distribution they build (the Web build and the Android app's Gradle build do).
 */
const sourcesRelease = (id: string) =>
  `https://github.com/{releaseRepository}/releases/tag/sources/${id}`;

interface UpstreamSource {
  name: string;
  version: string;
  file: string;
  url: string;
  sha256: string;
  about: string;
}

interface SourceSet {
  id: string;
  component: string;
  version: string;
  emscripten?: string;
  archiveSha256: string;
  sources: UpstreamSource[];
}

function sourceSet(component: string): SourceSet {
  const sets = (
    JSON.parse(readFileSync(join(root, sourcesManifest), "utf8")) as { sets: SourceSet[] }
  ).sets;
  const set = sets.find((entry) => entry.component === component);
  if (!set) throw new Error(`${sourcesManifest} has no set for ${component}`);
  return set;
}

function heifSources(): { libheifJs: string; emscripten: string; sources: UpstreamSource[] } {
  const set = sourceSet("libheif-js");
  if (!set.emscripten)
    throw new Error(`${sourcesManifest}: libheif-js names no Emscripten version`);
  return { libheifJs: set.version, emscripten: set.emscripten, sources: set.sources };
}

/** The agent provider logos, and the record of where each came from. */
const providerLogos = "apps/web/src/assets/provider-logos";

function logoSources(): {
  packages: Record<string, { version: string }>;
  files: Record<string, { package: string; from: string; sha256: string }>;
} {
  return JSON.parse(readFileSync(join(root, providerLogos, "sources.json"), "utf8"));
}

/** Every logo must be the recorded copy of its LobeHub Icons file, and every file a recorded one. */
function checkProviderLogos() {
  const { packages, files: recorded } = logoSources();
  for (const [name, entry] of Object.entries(recorded)) {
    if (!packages[entry.package])
      problems.push(`sources.json takes ${name} from ${entry.package}, which it does not record`);
  }
  for (const name of Object.keys(packages)) {
    if (!Object.values(recorded).some((entry) => entry.package === name))
      problems.push(`sources.json records ${name}, which no logo comes from`);
  }
  const present = readdirSync(join(root, providerLogos)).filter((name) => name !== "sources.json");
  for (const name of present) {
    const entry = recorded[name];
    if (!entry) {
      problems.push(`${providerLogos}/${name} has no source in sources.json`);
    } else if (sha256(readFileSync(join(root, providerLogos, name))) !== entry.sha256) {
      problems.push(`${providerLogos}/${name} differs from the copy sources.json records`);
    }
  }
  for (const name of Object.keys(recorded)) {
    if (!present.includes(name)) problems.push(`sources.json records ${name}, which is missing`);
  }
}

/**
 * Each source set must hold every source its notice promises, for the version that ships, and
 * the notice must point to its release and name each source's version.
 */
function checkSourceSets(components: Component[]) {
  const sets = (
    JSON.parse(readFileSync(join(root, sourcesManifest), "utf8")) as { sets: SourceSet[] }
  ).sets;
  // Every source release a notice points to is a set the gates check (scripts/third_party_sources.py
  // reads the same list from the Web build's notices).
  const ids = new Set(sets.map((set) => set.id));
  for (const notice of componentNotices) {
    const text = readText(join(root, notice.file));
    for (const [, id] of text.matchAll(/\/releases\/tag\/sources\/([A-Za-z0-9._-]+)/g)) {
      if (!ids.has((id as string).replace(/\.$/, ""))) {
        problems.push(
          `${notice.file} points to sources/${id}, which ${sourcesManifest} does not list`,
        );
      }
    }
  }
  for (const [component, expected] of Object.entries(sourceSets)) {
    const set = sets.find((entry) => entry.component === component);
    const shipped = components.find(sameComponent(expected));
    if (!set || !shipped) {
      problems.push(`${sourcesManifest}: no set for ${component}, or it no longer ships`);
      continue;
    }
    if (set.version !== shipped.version) {
      problems.push(`${sourcesManifest} pins ${component} ${set.version}, not ${shipped.version}`);
    }
    // A corrected archive takes a revision suffix, as a published one is never replaced.
    const name = `${expected.id}-${set.version}`;
    if (
      set.id !== name &&
      !new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-r[2-9][0-9]*$`).test(set.id)
    ) {
      problems.push(
        `${sourcesManifest}: set ${set.id} is not named after ${component} ${set.version} (or ${name}-r<N> for a correction)`,
      );
    }
    const names = set.sources.map((source) => source.name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...expected.sources].sort())) {
      problems.push(
        `${sourcesManifest}: ${set.id} holds ${names.join(", ")}, not ${expected.sources.join(", ")}`,
      );
    }
    if (!/^[0-9a-f]{64}$/.test(set.archiveSha256)) {
      problems.push(`${sourcesManifest}: ${set.id} pins no archive SHA-256`);
    }
    const notice = componentNotices.find(sameComponent(expected));
    const text = notice ? collapse(readText(join(root, notice.file))) : "";
    const url = sourcesRelease(set.id);
    if (!text.includes(url)) problems.push(`${notice?.file ?? component}: must point to ${url}`);
    for (const source of set.sources) {
      if (!text.includes(`${source.name} ${source.version}`)) {
        problems.push(`${notice?.file ?? component}: must name ${source.name} ${source.version}`);
      }
    }
  }
}

/** The version a TrueType font's name table states, such as 1.07.4 for "Version 1.07.4". */
function fontVersion(path: string): string {
  const font = readFileSync(path);
  const tables = font.readUInt16BE(4);
  for (let table = 0; table < tables; table++) {
    const record = 12 + table * 16;
    if (font.toString("latin1", record, record + 4) !== "name") continue;
    const name = font.readUInt32BE(record + 8);
    const count = font.readUInt16BE(name + 2);
    const strings = name + font.readUInt16BE(name + 4);
    for (let entry = 0; entry < count; entry++) {
      const at = name + 6 + entry * 12;
      if (font.readUInt16BE(at + 6) !== 5) continue;
      const bytes = font.subarray(
        strings + font.readUInt16BE(at + 10),
        strings + font.readUInt16BE(at + 10) + font.readUInt16BE(at + 8),
      );
      const text =
        font.readUInt16BE(at) === 3
          ? Buffer.from(bytes).swap16().toString("utf16le")
          : bytes.toString("latin1");
      const version = /Version ([0-9.]+)/.exec(text)?.[1];
      if (version) return version;
    }
  }
  throw new Error(`${path} states no version`);
}

/** The wasm-bindgen entry must name the version pdf.js's qcms module was built with. */
function checkWasmBindgen(components: Component[]) {
  const [directory] = [...(npmDirectories.get("pdfjs-dist") ?? [])];
  if (!directory) return;
  const module = readFileSync(join(directory, "wasm/qcms_bg.wasm"));
  // The producers section: the length-prefixed tool name, then its length-prefixed version.
  const field = Buffer.concat([Buffer.from([12]), Buffer.from("wasm-bindgen")]);
  const at = module.lastIndexOf(field);
  const start = at + field.length + 1;
  const version = at < 0 ? "" : module.toString("latin1", start, start + (module[start - 1] ?? 0));
  const entry = components.find((c) => c.ecosystem === "Asset" && c.name === "wasm-bindgen");
  if (entry?.version !== version) {
    problems.push(
      `pdf.js's qcms_bg.wasm names wasm-bindgen ${version || "(none)"}, the notices ${entry?.version ?? "none"}`,
    );
  }
}

/** The upstream tag of a library the libheif-js build compiles in. */
function upstreamVersion(name: string): string {
  const source = heifSources().sources.find((entry) => entry.name === name);
  if (!source) throw new Error(`${sourcesManifest} lists no ${name}`);
  return source.version;
}

/** Components that ship no license file but share their project's text with another component. */
const borrowedTexts: { ecosystem: Ecosystem; name: string; from: string }[] = [
  // Both crates come from github.com/dropbox/rust-alloc-no-stdlib; only alloc-no-stdlib ships it.
  { ecosystem: "Rust", name: "alloc-stdlib", from: "alloc-no-stdlib" },
];

/**
 * Canonical license texts, recognized among the files components ship by the SHA-256 of their
 * whitespace-collapsed text from `from` through `to`. Each is printed once: a component that ships
 * no license file uses one its expression allows, and a shipped file that contains one prints
 * only what surrounds it, such as its copyright lines.
 */
const standardTexts: Record<string, { from: string; to: string; sha256: string }> = {
  "Apache-2.0": {
    from: "Apache License Version 2.0, January 2004",
    to: "END OF TERMS AND CONDITIONS",
    sha256: "59d8f0ba87ad9a2f1a431123c8d16646e5b89ba53653e818f16d136d77263c99",
  },
  ISC: {
    from: "Permission to use, copy, modify, and/or distribute this software for any purpose",
    to: "PERFORMANCE OF THIS SOFTWARE.",
    sha256: "4829cc8e654be69dd1edcebedbda21758a239c230e38f532d6bf4b0adc1a0427",
  },
  MIT: {
    from: "Permission is hereby granted, free of charge",
    to: "OTHER DEALINGS IN THE SOFTWARE.",
    sha256: "fe2a9817987f862eaced948f0468c7f51d2fedfc48c5c505b246a49a3870e9a5",
  },
  "MPL-2.0": {
    from: "Mozilla Public License Version 2.0",
    to: "as defined by the Mozilla Public License, v. 2.0.",
    sha256: "a7fae6cb34ec631564f892e475d03e5d8781b78949caf5c54d404d384e30fffe",
  },
  "OFL-1.1": {
    from: "SIL Open Font License v1.1 =",
    to: "OTHER DEALINGS IN THE FONT SOFTWARE.",
    sha256: "2a6da7246145d43d6c2695ca9a847311723596f4a772241c42016505a654395f",
  },
};

/** Shipping Rust binaries, by the workspace package that builds them. */
const rustBinaries: Record<string, Artifact> = {
  "stoa-server": "Server",
  // The release collector ships in the Server image.
  "stoa-releases": "Server",
  "stoa-daemon": "Daemon",
  "stoa-desktop": "Desktop",
};

/** Shipping JavaScript workspaces. */
const npmRoots: { workspace: string; artifact: Artifact }[] = [
  { workspace: "apps/web", artifact: "Web" },
  { workspace: "apps/android", artifact: "Android" },
];

/**
 * The Maven libraries the release APK packages, as Gradle resolves the app's runtime classpath
 * (`./gradlew writeRuntimeDependencies`), with the license names each POM states. A release build
 * stops when Gradle resolves anything else.
 */
const androidRuntimeDependencies = "apps/android/android/runtime-dependencies.txt";

/** SPDX expressions of the license names the POMs state. */
const pomLicenses: Record<string, string> = {
  "The Apache Software License, Version 2.0": "Apache-2.0",
  "The Apache License, Version 2.0": "Apache-2.0",
  "Apache License, Version 2.0": "Apache-2.0",
  "Apache 2.0": "Apache-2.0",
  "BSD-3-Clause": "BSD-3-Clause",
  "Android Software Development Kit License": "LicenseRef-Android-SDK",
};

/** Libraries whose POM states no license, with the license their project states. */
const androidDeclaredLicenses: Record<string, { license: string; reason: string }> = {
  "com.google.guava:listenablefuture": {
    license: "Apache-2.0",
    reason: "its POM inherits Guava's license, Apache-2.0, from guava-parent",
  },
};

/** Where each group's source is. */
const androidRepositories: [RegExp, string][] = [
  [/^androidx\./, "https://android.googlesource.com/platform/frameworks/support"],
  [/^com\.google\.firebase$/, "https://github.com/firebase/firebase-android-sdk"],
  [/^com\.google\.android\.datatransport$/, "https://github.com/firebase/firebase-android-sdk"],
  [/^com\.google\.android\.gms$/, "—"],
  [/^com\.google\.errorprone$/, "https://github.com/google/error-prone"],
  [/^com\.google\.guava$/, "https://github.com/google/guava"],
  [/^com\.squareup\.okio$/, "https://github.com/square/okio"],
  [/^javax\.inject$/, "https://github.com/javax-inject/javax-inject"],
  [/^org\.apache\.cordova$/, "https://github.com/apache/cordova-android"],
  [/^org\.jetbrains\.kotlinx?$/, "https://github.com/JetBrains/kotlin"],
  [/^org\.jetbrains$/, "https://github.com/JetBrains/java-annotations"],
  [/^org\.jspecify$/, "https://github.com/jspecify/jspecify"],
];

/** License texts of Android libraries that ship no standard one. */
const androidLicenseFiles: Record<string, string[]> = {
  // A repackaged protobuf-javalite; protobuf's license, from protocolbuffers/protobuf.
  "androidx.datastore:datastore-preferences-external-protobuf": [
    "third_party/android/protobuf-LICENSE",
  ],
};

interface Asset {
  name: string;
  /** Defaults to that of the package the asset is within. */
  version?: string;
  license: string;
  repository: string;
  artifacts: Artifact[];
  /** Where the license files are: an npm package of the shipped closure, or the repository. */
  within?: string;
  /**
   * The installed packages whose builds the entry was worked out from; another version of one
   * must be checked again.
   */
  checkedFor?: { name: string; version: string }[];
  /** The version, read from the package the asset is within. */
  versionFrom?: (directory: string) => string;
  files: string[];
  note: string;
}

const fonts = "apps/web/src/assets/fonts";
/** Shipped files whose license differs from that of the package or repository holding them. */
const assets: Asset[] = [
  {
    name: "Sarasa Gothic",
    version: "Sarasa Term K Nerd v1.0.35-0",
    license: "OFL-1.1",
    repository: "https://github.com/be5invis/Sarasa-Gothic",
    artifacts: ["Web"],
    files: [`${fonts}/SARASA-OFL.txt`],
    note: `The terminal font, subset into ${fonts}/sarasa-term-k-nerd-regular`,
  },
  {
    name: "Sarasa Gothic Nerd Fonts",
    version: "v1.0.35-0",
    license: "MIT",
    repository: "https://github.com/jonz94/Sarasa-Gothic-Nerd-Fonts",
    artifacts: ["Web"],
    files: [`${fonts}/PATCH-BUILD-MIT.txt`],
    note: "The build that patches Nerd Fonts glyphs into Sarasa Gothic",
  },
  {
    name: "WOFF2 Sarasa Gothic Nerd Fonts",
    version: "v1.0.35-0",
    license: "ISC",
    repository: "https://github.com/jonz94/woff2-sarasa-gothic-nerd-fonts",
    artifacts: ["Web"],
    files: [`${fonts}/WOFF2-BUILD-ISC.txt`],
    note: "The WOFF2 build the subsets are cut from",
  },
  {
    name: "Nerd Fonts glyphs",
    version: "Nerd Fonts 3.4.0 in Sarasa Term K Nerd v1.0.35-0",
    license: "CC-BY-4.0 AND MIT AND OFL-1.1 AND Unlicense",
    repository: "https://github.com/ryanoasis/nerd-fonts",
    artifacts: ["Web"],
    files: [
      "LICENSE",
      "codicons-LICENSE.txt",
      "devicons-LICENSE",
      "font-awesome-LICENSE.txt",
      "font-awesome-extension-LICENCE",
      "font-logos-LICENSE",
      "iec-power-symbols-LICENSE.txt",
      "octicons-LICENSE",
      "pomicons-LICENSE",
      "powerline-extra-LICENSE",
      "powerline-symbols-LICENSE.txt",
      "seti-ui-LICENSE.md",
      "weather-icons-OFL.txt",
    ].map((file) => `third_party/nerd-fonts/${file}`),
    note: "Icon glyphs of the terminal font; each icon set keeps its own license (third_party/nerd-fonts/README.md): Codicons (Microsoft, CC-BY-4.0), Font Awesome's desktop font, Pomicons and Weather Icons (OFL-1.1), Font Logos (Unlicense), Devicons, Font Awesome Extension, IEC Power Symbols, Octicons, Powerline Symbols, Powerline Extra, Seti-UI and Nerd Fonts' own glyphs (MIT)",
  },
  {
    name: "libheif",
    version: upstreamVersion("libheif"),
    license: "LGPL-3.0-or-later",
    repository: "https://github.com/strukturag/libheif",
    artifacts: ["Web"],
    within: "libheif-js",
    // libheif's COPYING: the LGPL with the GPL it refers to.
    files: ["libheif-wasm/LICENSE"],
    note: "HEIF decoding, compiled to WASM by libheif-js; the Web build ships third_party/libheif/NOTICE, and the release that carries the build publishes the corresponding source",
  },
  {
    name: "libde265",
    version: upstreamVersion("libde265"),
    license: "LGPL-3.0-or-later",
    repository: "https://github.com/strukturag/libde265",
    artifacts: ["Web"],
    within: "libheif-js",
    // libheif's COPYING: the LGPL with the GPL it refers to.
    files: ["libheif-wasm/LICENSE"],
    note: "The HEVC decoder libheif-js builds libheif with; see libheif",
  },
  {
    name: "Foxit standard fonts",
    license: "BSD-3-Clause",
    repository: "https://pdfium.googlesource.com/pdfium",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["standard_fonts/LICENSE_FOXIT"],
    note: "pdf.js standard fonts, served from the Web build",
  },
  {
    name: "Liberation Sans",
    license: "LicenseRef-Liberation-1",
    repository: "https://github.com/liberationfonts/liberation-fonts",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    // The release its TTFs come from, as their name tables say.
    versionFrom: (directory) =>
      fontVersion(join(directory, "standard_fonts/LiberationSans-Regular.ttf")),
    files: ["standard_fonts/LICENSE_LIBERATION"],
    note: "Liberation fonts release whose LiberationSans-*.ttf pdf.js ships as standard fonts, served from the Web build in pdfjs-dist",
  },
  {
    name: "Adobe CMaps",
    license: "BSD-3-Clause",
    repository: "https://github.com/adobe-type-tools/cmap-resources",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["cmaps/LICENSE"],
    note: "Character maps pdf.js reads for CJK PDFs",
  },
  {
    name: "pdf.js ICC profile",
    license: "CC0-1.0",
    repository: "https://github.com/mozilla/pdf.js",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["iccs/LICENSE"],
    note: "Colour profile pdf.js converts CMYK images with",
  },
  {
    name: "PDFium JBIG2 decoder",
    license: "Apache-2.0 AND BSD-3-Clause",
    repository: "https://pdfium.googlesource.com/pdfium",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["wasm/LICENSE_JBIG2", "wasm/LICENSE_PDFJS_JBIG2"],
    note: "WASM decoder pdf.js loads for JBIG2 images",
  },
  {
    name: "OpenJPEG",
    license: "BSD-2-Clause",
    repository: "https://github.com/uclouvain/openjpeg",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["wasm/LICENSE_OPENJPEG", "wasm/LICENSE_PDFJS_OPENJPEG"],
    note: "WASM decoder pdf.js loads for JPEG 2000 images",
  },
  {
    name: "qcms",
    license: "MIT",
    repository: "https://github.com/FirefoxGraphics/qcms",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["wasm/LICENSE_QCMS", "wasm/LICENSE_PDFJS_QCMS"],
    note: "WASM colour management pdf.js loads",
  },
  {
    name: "wasm-bindgen",
    version: "0.2.126",
    license: "Apache-2.0 OR MIT",
    repository: "https://github.com/wasm-bindgen/wasm-bindgen",
    artifacts: ["Web"],
    // The version qcms_bg.wasm's producers section names; licenses:check compares them.
    files: ["third_party/wasm-bindgen/LICENSE-MIT"],
    note: "The Rust-to-JavaScript glue compiled into pdf.js's qcms module (qcms_bg.wasm and its loader)",
  },
  {
    name: "QuickJS",
    license: "MIT",
    repository: "https://bellard.org/quickjs/",
    artifacts: ["Web"],
    within: "pdfjs-dist",
    files: ["wasm/LICENSE_QUICKJS", "wasm/LICENSE_PDFJS_QUICKJS"],
    note: "WASM sandbox pdf.js runs PDF scripts in",
  },
  {
    name: "Agent provider logos",
    version: "—",
    license: "LicenseRef-Trademark",
    repository: "—",
    artifacts: ["Web"],
    files: [],
    note: `${providerLogos}: Antigravity (Google), Claude (Anthropic), Codex (OpenAI) and Grok (xAI)`,
  },
  {
    name: "LobeHub Icons",
    version: Object.entries(logoSources().packages)
      .map(([name, { version }]) => `${name} ${version}`)
      .join(", "),
    license: "MIT",
    repository: "https://github.com/lobehub/lobe-icons",
    artifacts: ["Web"],
    files: ["third_party/lobe-icons/LICENSE"],
    note: `The artwork of the agent provider logos in ${providerLogos}, copied unchanged (sources.json there)`,
  },
  ...emscriptenRuntime(),
  ...elkjsLibraries(),
  {
    name: "Lucide icons",
    license: "ISC",
    repository: "https://github.com/lucide-icons/lucide",
    artifacts: ["Desktop"],
    within: "lucide",
    files: ["LICENSE"],
    note: "Icons drawn in the Desktop app's start pages (apps/desktop/start)",
  },
];

/**
 * The runtime Emscripten compiles into the WebAssembly the Web build ships: libheif-js's module
 * and pdf.js's jbig2, openjpeg and quickjs-eval decoders (third_party/emscripten/README.md).
 */
function emscriptenRuntime(): Asset[] {
  const directory = "third_party/emscripten";
  const libheif = `Emscripten ${heifSources().emscripten} (libheif-js)`;
  const pdfjs = "Emscripten 5.0 or 6.0 (pdf.js decoders)";
  const builds = [
    { name: "libheif-js", version: heifSources().libheifJs },
    { name: "pdfjs-dist", version: "6.5.438" },
  ];
  const where =
    "compiled into libheif-js's WebAssembly and pdf.js's jbig2, openjpeg and quickjs-eval decoders";
  return [
    {
      name: "Emscripten runtime",
      version: `${libheif}; ${pdfjs}`,
      license: "MIT OR NCSA",
      repository: "https://github.com/emscripten-core/emscripten",
      artifacts: ["Web"],
      checkedFor: builds,
      files: [`${directory}/LICENSE`],
      note: `Emscripten's JavaScript runtime and system library code (embind, emmalloc), ${where}`,
    },
    {
      name: "musl libc",
      version: `${libheif}; ${pdfjs}`,
      license: "MIT",
      repository: "https://musl.libc.org",
      artifacts: ["Web"],
      checkedFor: builds,
      files: [`${directory}/musl-COPYRIGHT-3.1.61`, `${directory}/musl-COPYRIGHT-6.0`],
      note: `The C library, as Emscripten carries it, ${where}`,
    },
    {
      name: "LLVM compiler-rt",
      version: `${libheif}; ${pdfjs}`,
      license: "Apache-2.0 WITH LLVM-exception OR MIT OR NCSA",
      repository: "https://github.com/llvm/llvm-project",
      artifacts: ["Web"],
      checkedFor: builds,
      files: [`${directory}/compiler-rt-LICENSE.TXT`],
      note: `Compiler runtime, as Emscripten carries it, ${where}`,
    },
    {
      name: "LLVM libc++ and libc++abi",
      version: `${libheif}; ${pdfjs}`,
      license: "Apache-2.0 WITH LLVM-exception",
      repository: "https://github.com/llvm/llvm-project",
      artifacts: ["Web"],
      checkedFor: builds,
      files: [`${directory}/libcxx-LICENSE.TXT`, `${directory}/libcxxabi-LICENSE.TXT`],
      note: "The C++ library, as Emscripten carries it, in the C++ builds: libheif-js's WebAssembly and pdf.js's jbig2 decoder (PDFium)",
    },
    {
      name: "dlmalloc",
      version: libheif,
      license: "CC0-1.0",
      repository: "https://gee.cs.oswego.edu/dl/html/malloc.html",
      artifacts: ["Web"],
      checkedFor: builds.slice(0, 1),
      files: [`${directory}/dlmalloc-NOTICE`],
      note: "Emscripten's default malloc, in libheif-js's WebAssembly",
    },
  ];
}

/**
 * The Java libraries GWT compiles into elkjs with Eclipse ELK, as elkjs's build.gradle names them
 * at the tag of the elkjs that Mermaid's bundle embeds (third_party/elkjs/NOTICE).
 */
function elkjsLibraries(): Asset[] {
  const directory = "third_party/elkjs";
  const checkedFor = [{ name: "elkjs", version: "0.12.0" }];
  const into = "Compiled by GWT into elkjs, which Mermaid's prebuilt bundle embeds";
  return [
    {
      name: "Guava",
      version: "31.1-jre (guava-gwt)",
      license: "Apache-2.0",
      repository: "https://github.com/google/guava",
      artifacts: ["Web"],
      checkedFor,
      files: [`${directory}/guava-NOTICE`, `${directory}/guava-COPYING`],
      note: into,
    },
    {
      name: "GWT runtime",
      version: "2.11.0 (gwt-user)",
      license: "Apache-2.0",
      repository: "https://github.com/gwtproject/gwt",
      artifacts: ["Web"],
      checkedFor,
      files: [`${directory}/gwt-NOTICE`, `${directory}/gwt-COPYING`],
      note: `${into}: GWT's runtime and Java runtime emulation`,
    },
    {
      name: "EMF for GWT",
      version: "2.12.4 (emf-common, emf-ecore)",
      license: "EPL-1.0",
      repository: "https://github.com/Axellience/emfgwt",
      artifacts: ["Web"],
      checkedFor,
      files: [`${directory}/emf-gwt-NOTICE`, `${directory}/emf-gwt-LICENSE`],
      note: `${into}: the Eclipse Modeling Framework, ported to GWT`,
    },
    {
      name: "Eclipse Xbase runtime library",
      version: "2.36.0 (xbase.lib, xtend.lib)",
      license: "EPL-2.0",
      repository: "https://github.com/eclipse/xtext",
      artifacts: ["Web"],
      checkedFor,
      files: [`${directory}/xtext-NOTICE`, `${directory}/xtext-LICENSE`],
      note: into,
    },
  ];
}

interface Proprietary {
  name: string;
  artifacts: Artifact[];
  /** The shipped component that brings it in, at the version `statement` was written for. */
  via: { ecosystem: Ecosystem; name: string; version: string };
  statement: string;
  /** Its license, when the notices must reproduce it. */
  file?: string;
}

/** Binaries without source, under their vendor's license rather than an open-source one. */
const proprietary: Proprietary[] = [
  {
    name: "Google Play services client libraries",
    artifacts: ["Android"],
    via: {
      ecosystem: "Android",
      name: "com.google.firebase:firebase-messaging",
      version: "25.0.1",
    },
    statement:
      "The Android app receives Push notifications through Firebase Cloud Messaging " +
      "(com.google.firebase:firebase-messaging 25.0.1), which brings in Google Play services " +
      "client libraries (com.google.android.gms:play-services-*) and Firebase's iid-interop and " +
      "measurement-connector libraries, listed under Android libraries with the versions the " +
      "release resolves. Google distributes them as binaries, without source, under the Android " +
      "Software Development Kit License: https://developer.android.com/studio/terms",
  },
  {
    name: "Microsoft Edge WebView2 loader",
    artifacts: ["Desktop"],
    via: { ecosystem: "Rust", name: "webview2-com-sys", version: "0.38.2" },
    statement:
      "The Windows Desktop app links Microsoft's WebView2 loader (WebView2LoaderStatic.lib of " +
      "the Microsoft.Web.WebView2 SDK 1.0.3650.58, which webview2-com-sys 0.38.2 carries). " +
      "Microsoft distributes it as a binary, without source, under the SDK's license below " +
      "(https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3650.58/License).",
    file: "third_party/webview2/LICENSE.txt",
  },
];

/** Where each artifact's notices are written, for its release to ship. */
const artifactNotices = (artifact: Artifact) =>
  `third_party/notices/${artifact.toLowerCase()}/THIRD_PARTY_NOTICES.md`;
const artifactTitles: Record<Artifact, string> = {
  Server: "the Stoa Server",
  Daemon: "the Stoa Daemon",
  Desktop: "the Stoa Desktop app",
  Web: "the Stoa Web app",
  Android: "the Stoa Android app",
};
/** What each artifact's own notices cover: the Android app bundles the Web build. */
const covers: Record<Artifact, Artifact[]> = {
  Server: ["Server"],
  Daemon: ["Daemon"],
  Desktop: ["Desktop"],
  Web: ["Web"],
  Android: ["Web", "Android"],
};

// ---------------------------------------------------------------------------------------------
// Collection

interface LicenseFile {
  /** The file's path inside its package. */
  label: string;
  text: string;
  /** Whether it states a license, as opposed to a NOTICE that accompanies one. */
  license: boolean;
}

interface Component {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  license: string;
  repository: string;
  authors: string[];
  artifacts: Set<Artifact>;
  files: LicenseFile[];
  note?: string;
  /** The parsed license, once it parses. */
  expression?: Expression;
}

const problems: string[] = [];

const licenseFileName = /^(licen[cs]e|copying|notice|unlicense)/i;
const licenseTextName = /^(licen[cs]e|copying|unlicense)/i;

/** A text file with Unix line endings, so the notices print it alike from any package. */
const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");

/** License and notice files at the top of a package directory, and in a LICENSES directory. */
function licenseFiles(directory: string, extra: string[] = []): LicenseFile[] {
  const found = new Set(extra);
  for (const entry of readdirSync(directory)) {
    if (!licenseFileName.test(entry)) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      for (const inner of readdirSync(path)) found.add(`${entry}/${inner}`);
    } else {
      found.add(entry);
    }
  }
  return [...found].sort().map((label) => ({
    label,
    text: readText(join(directory, label)),
    license: extra.includes(label) || licenseTextName.test(basename(label)),
  }));
}

function sortedArtifacts(artifacts: Iterable<Artifact>): Artifact[] {
  const order: Artifact[] = ["Server", "Daemon", "Desktop", "Web", "Android"];
  return [...artifacts].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

interface CargoPackage {
  id: string;
  name: string;
  version: string;
  license: string | null;
  license_file: string | null;
  repository: string | null;
  authors: string[];
  manifest_path: string;
}

interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  resolve: {
    nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
  };
}

function rustComponents(): Component[] {
  const result = spawnSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo metadata failed:\n${result.stderr}`);
  const metadata = JSON.parse(result.stdout) as CargoMetadata;
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const members = new Set(metadata.workspace_members);
  const reached = new Map<string, Set<Artifact>>();
  for (const [binary, artifact] of Object.entries(rustBinaries)) {
    const start = metadata.workspace_members.find((id) => packages.get(id)?.name === binary);
    if (!start) throw new Error(`No workspace package ${binary}`);
    const stack = [start];
    const seen = new Set<string>();
    while (stack.length) {
      const id = stack.pop() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!members.has(id)) {
        const artifacts = reached.get(id) ?? new Set();
        artifacts.add(artifact);
        reached.set(id, artifacts);
      }
      const node = nodes.get(id);
      if (!node) throw new Error(`cargo metadata resolves no node ${id}`);
      for (const dep of node.deps) {
        if (dep.dep_kinds.some((kind) => kind.kind === null)) stack.push(dep.pkg);
      }
    }
  }
  return [...reached].map(([id, artifacts]) => {
    const pkg = packages.get(id);
    if (!pkg) throw new Error(`cargo metadata lists no package ${id}`);
    const directory = dirname(pkg.manifest_path);
    return {
      ecosystem: "Rust",
      name: pkg.name,
      version: pkg.version,
      // Cargo still accepts the deprecated `/` between alternatives.
      license: pkg.license?.split("/").join(" OR ") ?? "",
      repository: pkg.repository ?? "",
      authors: pkg.authors,
      artifacts,
      files: licenseFiles(directory, pkg.license_file ? [pkg.license_file] : []),
    };
  });
}

interface PackageJson {
  name: string;
  version: string;
  license?: unknown;
  repository?: unknown;
  author?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const readPackage = (directory: string) =>
  JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as PackageJson;

/** Node's resolution: the nearest node_modules/<name> up from a package's real directory. */
function resolvePackage(name: string, from: string): string | null {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (directory === root) return null;
  }
}

function npmRepository(value: unknown): string {
  const url =
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null && "url" in value
        ? String(value.url)
        : "";
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return `https://github.com/${url}`;
  return url
    .replace(/^github:/, "https://github.com/")
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/\.git$/, "");
}

function npmAuthor(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null && "name" in value) return [String(value.name)];
  return [];
}

/** Installed directories of the npm closure, by package name, for the assets inside them. */
const npmDirectories = new Map<string, Set<string>>();

/**
 * Prebuilt bundles the Web build serves as their packages publish them; their source maps name the
 * packages compiled in. Their own source (`../src`, and Mermaid's parser package from the same
 * repository) is the bundle package's.
 */
const prebuiltBundles = [{ package: "mermaid", bundle: "dist/mermaid.min.js" }];
/** License files of packages embedded in a prebuilt bundle at a version not installed. */
const bundledPackages = "third_party/bundled";

function addNpm(components: Map<string, Component>, directory: string, artifact: Artifact) {
  const pkg = readPackage(directory);
  const key = `${pkg.name}@${pkg.version}`;
  const known = components.get(key);
  if (known) {
    known.artifacts.add(artifact);
    return;
  }
  components.set(key, {
    ecosystem: "npm",
    name: pkg.name,
    version: pkg.version,
    license: npmLicense(pkg),
    repository: npmRepository(pkg.repository),
    authors: npmAuthor(pkg.author),
    artifacts: new Set([artifact]),
    files: licenseFiles(directory, nestedFiles(pkg.name)),
  });
}

/** The packages a prebuilt bundle's source map names, by the pnpm store paths it was built from. */
function embeddedPackages(directory: string, bundle: string): { name: string; version: string }[] {
  const map = JSON.parse(readFileSync(join(directory, `${bundle}.map`), "utf8")) as {
    sources: string[];
  };
  const found = new Map<string, { name: string; version: string }>();
  for (const source of map.sources) {
    const store = /node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(
      source,
    );
    if (store?.[1] && store[2]) {
      const folder = store[1].split("_")[0] as string;
      const version = folder.slice(folder.lastIndexOf("@") + 1);
      found.set(`${store[2]}@${version}`, { name: store[2], version });
    } else if (!/^\.\.\/(src|\.\.\/parser\/dist)\//.test(source)) {
      problems.push(`${bundle}: source ${source} is neither the bundle's own nor a package's`);
    }
  }
  return [...found.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
}

/** An installed copy of exactly this package version, or its license files under `third_party`. */
function bundledDirectory(name: string, version: string): string | null {
  const store = join(root, "node_modules/.bun");
  const prefix = `${name.replace("/", "+")}@${version}`;
  for (const entry of readdirSync(store)) {
    if (entry !== prefix && !entry.startsWith(`${prefix}+`)) continue;
    const directory = join(store, entry, "node_modules", name);
    if (existsSync(join(directory, "package.json")) && readPackage(directory).version === version) {
      return realpathSync(directory);
    }
  }
  const vendored = join(root, bundledPackages, prefix);
  return existsSync(join(vendored, "package.json")) ? vendored : null;
}

/** Copies the package.json and license files of embedded packages that are not installed. */
async function fetchBundled() {
  for (const bundle of prebuiltBundles) {
    const directory = resolvePackage(bundle.package, realpathSync(join(root, "apps/web")));
    if (!directory) throw new Error(`${bundle.package} is not installed; run bun install`);
    for (const { name, version } of embeddedPackages(directory, bundle.bundle)) {
      if (bundledDirectory(name, version)) continue;
      const tarball = `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
      const response = await fetch(tarball);
      if (!response.ok) throw new Error(`${tarball}: ${response.status}`);
      const scratch = join(root, bundledPackages, ".download");
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(scratch, "package.tgz"), Buffer.from(await response.arrayBuffer()));
      const unpacked = spawnSync("tar", ["-xzf", "package.tgz"], { cwd: scratch });
      if (unpacked.status !== 0) throw new Error(`${tarball}: ${unpacked.stderr}`);
      const target = join(root, bundledPackages, `${name.replace("/", "+")}@${version}`);
      mkdirSync(target, { recursive: true });
      for (const entry of ["package.json", ...readdirSync(join(scratch, "package"))]) {
        if (entry !== "package.json" && !licenseFileName.test(entry)) continue;
        if (statSync(join(scratch, "package", entry)).isFile()) {
          writeFileSync(join(target, entry), readFileSync(join(scratch, "package", entry)));
        }
      }
      rmSync(scratch, { recursive: true, force: true });
      console.log(`Copied ${name}@${version}'s license files into ${bundledPackages}`);
    }
  }
}

function npmComponents(): Component[] {
  const components = new Map<string, Component>();
  for (const { workspace, artifact } of npmRoots) {
    const stack = [realpathSync(join(root, workspace))];
    const seen = new Set<string>();
    while (stack.length) {
      const directory = stack.pop() as string;
      if (seen.has(directory)) continue;
      seen.add(directory);
      const pkg = readPackage(directory);
      const inWorkspace = !relative(root, directory).split(sep).includes("node_modules");
      if (!inWorkspace) {
        addNpm(components, directory, artifact);
        const directories = npmDirectories.get(pkg.name) ?? new Set();
        directories.add(directory);
        npmDirectories.set(pkg.name, directories);
        const prebuilt = prebuiltBundles.find((bundle) => bundle.package === pkg.name);
        if (prebuilt) {
          // The build serves the published bundle, so what ships is what it embeds, at the
          // versions it was built with, not the dependencies installed beside it.
          for (const embedded of embeddedPackages(directory, prebuilt.bundle)) {
            const found = bundledDirectory(embedded.name, embedded.version);
            if (!found) {
              problems.push(
                `${pkg.name}'s ${prebuilt.bundle} embeds ${embedded.name}@${embedded.version}, whose license is neither installed nor in ${bundledPackages}; run bun tooling/licenses.ts --fetch-bundled`,
              );
              continue;
            }
            addNpm(components, found, artifact);
          }
          continue;
        }
      }
      const required = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}).filter(
          (name) => !pkg.peerDependenciesMeta?.[name]?.optional,
        ),
      ];
      for (const name of required) {
        const found = resolvePackage(name, directory);
        if (!found) {
          problems.push(`${pkg.name}: dependency ${name} is not installed; run bun install`);
          continue;
        }
        stack.push(found);
      }
      // Optional dependencies are left out: in this closure they are Node-only builds (such as
      // pdfjs-dist's canvas, installed for the machine's own platform) and type packages, which
      // the browser bundle does not load.
    }
  }
  return [...components.values()];
}

const usedDeclarations = new Set<(typeof declaredLicenses)[number]>();
const usedNestedLicenseFiles = new Set<(typeof nestedLicenseFiles)[number]>();

function nestedFiles(name: string): string[] {
  const entry = nestedLicenseFiles.find((nested) => nested.name === name);
  if (!entry) return [];
  usedNestedLicenseFiles.add(entry);
  return entry.files;
}

function npmLicense(pkg: PackageJson): string {
  const declared = declaredLicenses.find(
    (entry) => entry.name === pkg.name && entry.version === pkg.version,
  );
  if (declared) {
    if (pkg.license !== undefined) {
      problems.push(
        `${pkg.name}@${pkg.version} now declares a license; drop its declaredLicenses entry`,
      );
    }
    usedDeclarations.add(declared);
    return declared.license;
  }
  if (typeof pkg.license === "string") return pkg.license;
  problems.push(`${pkg.name}@${pkg.version}: package.json declares no SPDX license expression`);
  return "";
}

/**
 * The Android modules the APK packages: the app, Capacitor's Cordova plugin module and the
 * Capacitor modules `capacitor.settings.gradle` includes, by their directories.
 */
function androidModules(): string[] {
  const android = join(root, "apps/android/android");
  const included = ["settings.gradle", "capacitor.settings.gradle"].flatMap((file) =>
    [...readText(join(android, file)).matchAll(/projectDir = new File\('([^']+)'\)/g)].map(
      (match) => resolve(android, match[1] as string),
    ),
  );
  return [join(android, "app"), ...included];
}

function androidComponents(): Component[] {
  // Each module packages the jars in its libs directories, which have no POM to name a license.
  for (const module of androidModules()) {
    for (const libs of ["libs", "src/main/libs"]) {
      const directory = join(module, libs);
      if (!existsSync(directory)) continue;
      for (const jar of readdirSync(directory).filter((name) => name.endsWith(".jar"))) {
        problems.push(
          `${relative(root, join(directory, jar))}: a local jar the notices do not cover`,
        );
      }
    }
  }
  const used = new Set<string>();
  const lines = readText(join(root, androidRuntimeDependencies)).trimEnd().split("\n");
  for (const line of lines.filter((entry) => entry.startsWith("local:"))) {
    problems.push(
      `${androidRuntimeDependencies}: ${line.trim()} is a local jar the notices do not cover`,
    );
  }
  const components = lines
    .filter((line) => !line.startsWith("local:"))
    .map((line): Component => {
      const [coordinate = "", stated = ""] = line.split("\t");
      const [group = "", artifact = "", version = ""] = coordinate.split(":");
      const name = `${group}:${artifact}`;
      const names = stated ? stated.split("; ") : [];
      let license = names.map((value) => pomLicenses[value] ?? "").join(" AND ");
      if (names.some((value) => !pomLicenses[value])) {
        problems.push(`${name}: its POM's license ${stated} has no SPDX entry in pomLicenses`);
      }
      const declared = androidDeclaredLicenses[name];
      if (declared) {
        if (names.length) problems.push(`${name} now states a license; drop its declaration`);
        used.add(name);
        license = declared.license;
      } else if (!names.length) {
        problems.push(`${name}: its POM states no license; declare it in androidDeclaredLicenses`);
      }
      const repository = androidRepositories.find(([pattern]) => pattern.test(group))?.[1];
      if (!repository) problems.push(`${name}: androidRepositories names no source for ${group}`);
      const files = androidLicenseFiles[name] ?? [];
      if (files.length) used.add(`files ${name}`);
      return {
        ecosystem: "Android",
        name,
        version,
        license,
        repository: repository ?? "",
        authors: [],
        artifacts: new Set(["Android"]),
        files: files.map((file) => ({
          label: file,
          text: readText(join(root, file)),
          license: true,
        })),
      };
    });
  for (const name of Object.keys(androidDeclaredLicenses)) {
    if (!used.has(name))
      problems.push(`androidDeclaredLicenses lists ${name}, which no longer ships`);
  }
  for (const name of Object.keys(androidLicenseFiles)) {
    if (!used.has(`files ${name}`))
      problems.push(`androidLicenseFiles lists ${name}, which no longer ships`);
  }
  return components;
}

function assetComponents(): Component[] {
  return assets.map((asset) => {
    let directory = root;
    let version = asset.version;
    if (asset.within) {
      const directories = [...(npmDirectories.get(asset.within) ?? [])];
      if (directories.length !== 1) {
        throw new Error(
          `${asset.name}: expected one installed ${asset.within}, found ${directories.length}`,
        );
      }
      directory = directories[0] as string;
      version ??=
        asset.versionFrom?.(directory) ?? `${asset.within} ${readPackage(directory).version}`;
    }
    if (!version) throw new Error(`${asset.name}: an asset outside a package needs a version`);
    return {
      ecosystem: "Asset",
      name: asset.name,
      version,
      license: asset.license,
      repository: asset.repository,
      authors: [],
      artifacts: new Set(asset.artifacts),
      files: asset.files.map((file) => ({
        label: asset.within ? `${asset.within}/${file}` : file,
        text: readText(join(directory, file)),
        license: true,
      })),
      note: asset.note,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// SPDX expressions

type Expression =
  | { kind: "license"; id: string; addition?: string }
  | { kind: "and" | "or"; terms: Expression[] };

function parseExpression(text: string): Expression {
  const tokens = text.replaceAll("(", " ( ").replaceAll(")", " ) ").split(/\s+/).filter(Boolean);
  let position = 0;
  const fail = (message: string): never => {
    throw new Error(`license expression ${JSON.stringify(text)}: ${message}`);
  };
  const next = () => tokens[position++] ?? fail("ends early");
  const identifier = (token: string) =>
    /^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(token) && !["AND", "OR", "WITH"].includes(token)
      ? token
      : fail(`unexpected ${token}`);
  const atom = (): Expression => {
    const token = next();
    if (token === "(") {
      const inner = either();
      if (next() !== ")") fail("unbalanced parenthesis");
      return inner;
    }
    const id = identifier(token);
    if (tokens[position] !== "WITH") return { kind: "license", id };
    position++;
    return { kind: "license", id, addition: identifier(next()) };
  };
  const group = (kind: "and" | "or", operand: () => Expression): Expression => {
    const terms = [operand()];
    while (tokens[position] === kind.toUpperCase()) {
      position++;
      terms.push(operand());
    }
    return terms.length === 1 ? (terms[0] as Expression) : { kind, terms };
  };
  const both = () => group("and", atom);
  const either = () => group("or", both);
  if (!tokens.length) fail("is empty");
  const expression = either();
  if (position !== tokens.length) fail(`unexpected ${tokens[position]}`);
  return expression;
}

/** The expression with nested operators flattened and operands sorted. */
function canonical(expression: Expression): Expression {
  if (expression.kind === "license") return expression;
  const terms = expression.terms
    .map(canonical)
    .flatMap((term) => (term.kind === expression.kind ? term.terms : [term]));
  const unique = [...new Map(terms.map((term) => [render(term), term])).values()];
  unique.sort((a, b) => render(a).localeCompare(render(b)));
  return unique.length === 1 ? (unique[0] as Expression) : { kind: expression.kind, terms: unique };
}

function render(expression: Expression, parent?: "and" | "or"): string {
  if (expression.kind === "license") {
    return expression.addition ? `${expression.id} WITH ${expression.addition}` : expression.id;
  }
  const text = expression.terms
    .map((term) => render(term, expression.kind))
    .join(expression.kind === "and" ? " AND " : " OR ");
  return parent && parent !== expression.kind ? `(${text})` : text;
}

/** Whether the allowed licenses, less any `without`, satisfy the expression. */
function permitted(expression: Expression, without = new Set<string>()): boolean {
  switch (expression.kind) {
    case "license":
      return (
        allowed.has(expression.id) &&
        !without.has(expression.id) &&
        (!expression.addition || allowedAdditions.has(expression.addition))
      );
    case "and":
      return expression.terms.every((term) => permitted(term, without));
    case "or":
      return expression.terms.some((term) => permitted(term, without));
  }
}

/** Licenses with a standard text that satisfy the expression, preferring allowed ones. */
function standardChoice(expression: Expression, found: Set<string>): string[] | null {
  switch (expression.kind) {
    case "license":
      return !expression.addition && found.has(expression.id) ? [expression.id] : null;
    case "and": {
      const chosen = expression.terms.map((term) => standardChoice(term, found));
      return chosen.every((ids) => ids) ? [...new Set(chosen.flat() as string[])] : null;
    }
    case "or": {
      const ordered = [...expression.terms].sort(
        (a, b) => Number(permitted(b)) - Number(permitted(a)),
      );
      for (const term of ordered) {
        const chosen = standardChoice(term, found);
        if (chosen) return chosen;
      }
      return null;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Notices

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const describe = (component: Component) =>
  `${component.ecosystem} ${component.name} ${component.version}`;
const named = (component: Component) => `${component.name} ${component.version}`;
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ") || "—";
type Named = { ecosystem: Ecosystem; name: string };
const sameComponent = (component: Named) => (entry: Named) =>
  entry.ecosystem === component.ecosystem && entry.name === component.name;

function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text.trimEnd()}\n${fence}`;
}

/** Matches the collapsed text in a file whatever its line breaks and indentation. */
function spacingPattern(collapsed: string): RegExp {
  return new RegExp(
    collapsed
      .split(" ")
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+"),
  );
}

interface Standard {
  id: string;
  collapsed: string;
  pattern: RegExp;
  /** The text in the layout of the first file that carries it. */
  text: string;
}

/** The standard texts some shipped license file carries exactly. */
function findStandardTexts(components: Component[]): Standard[] {
  const found = new Map<string, Standard>();
  for (const component of components) {
    for (const file of component.files) {
      const collapsed = collapse(file.text);
      for (const [id, standard] of Object.entries(standardTexts)) {
        if (found.has(id)) continue;
        const start = collapsed.indexOf(standard.from);
        const end = collapsed.indexOf(standard.to, start);
        if (start < 0 || end < 0) continue;
        const span = collapsed.slice(start, end + standard.to.length);
        if (sha256(span) !== standard.sha256) continue;
        const pattern = spacingPattern(span);
        const text = pattern.exec(file.text)?.[0];
        if (!text) throw new Error(`${file.label}: the ${id} text does not match its own layout`);
        found.set(id, { id, collapsed: span, pattern, text });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** A license file with each standard text it carries replaced by a reference to it. */
function reduce(text: string, standards: Standard[]): { text: string; uses: string[] } {
  const uses: string[] = [];
  let reduced = text;
  for (const standard of standards) {
    if (!collapse(reduced).includes(standard.collapsed)) continue;
    reduced = reduced.replace(standard.pattern, `[The standard ${standard.id} text.]`);
    uses.push(standard.id);
  }
  return { text: reduced, uses };
}

interface TextEntry {
  text: string;
  labels: Set<string>;
  users: Set<Component>;
}

/** Everything the notices print, for every artifact. */
interface Notices {
  components: Component[];
  standards: Standard[];
  /** Components under each standard text, by license id. */
  standardUsers: Map<string, Set<Component>>;
  /** Components without a file of their own that use a standard text. */
  fileless: Set<Component>;
  /** Each shipped text once, keyed by its collapsed form once standard texts are taken out. */
  texts: TextEntry[];
  missing: { component: Component; reason: string }[];
}

const order = (component: Component) => ecosystems.findIndex((e) => e.id === component.ecosystem);

function collect(): Notices {
  const components = [
    ...rustComponents(),
    ...npmComponents(),
    ...androidComponents(),
    ...assetComponents(),
  ].sort(
    (a, b) =>
      order(a) - order(b) ||
      a.name.localeCompare(b.name) ||
      Bun.semver.order(a.version, b.version) ||
      a.version.localeCompare(b.version),
  );

  for (const notice of componentNotices) {
    const component = components.find(sameComponent(notice));
    if (!component) {
      problems.push(`${notice.file} describes ${notice.name}, which no release ships`);
      continue;
    }
    const text = readText(join(root, notice.file));
    if (!collapse(text).includes(named(component))) {
      problems.push(`${notice.file} must name ${named(component)}`);
    }
    component.files.push({ label: notice.file, text, license: false });
  }
  checkSourceSets(components);
  checkWasmBindgen(components);
  for (const asset of assets) {
    for (const build of asset.checkedFor ?? []) {
      const shipped = components
        .filter((c) => c.ecosystem === "npm" && c.name === build.name)
        .map((c) => c.version);
      if (!shipped.includes(build.version)) {
        problems.push(
          `${asset.name} was worked out for ${build.name} ${build.version}, but ${shipped.join(", ") || "none"} ships; check it again and update it`,
        );
      }
    }
  }
  checkProviderLogos();
  for (const entry of proprietary) {
    const via = components.find(sameComponent(entry.via));
    if (!via || via.version !== entry.via.version) {
      problems.push(
        `proprietary ${entry.name} was described for ${entry.via.name} ${entry.via.version}, ` +
          `which ships ${via ? `as ${via.version}` : "no longer"}; check it and update the entry`,
      );
    } else if (!entry.artifacts.every((artifact) => via.artifacts.has(artifact))) {
      problems.push(`proprietary ${entry.name}: ${named(via)} does not ship in all its artifacts`);
    }
  }

  for (const entry of borrowedTexts) {
    const lender = components.find(sameComponent({ ecosystem: entry.ecosystem, name: entry.from }));
    const borrower = components.find(sameComponent(entry));
    if (!lender || !borrower) {
      problems.push(`borrowedTexts: ${entry.name} or ${entry.from} is no longer shipped`);
      continue;
    }
    if (borrower.files.some((file) => file.license)) {
      problems.push(`${describe(borrower)} now ships a license file; drop its borrowedTexts entry`);
    }
    borrower.files.push(...lender.files.filter((file) => file.license));
  }
  for (const entry of declaredLicenses) {
    if (!usedDeclarations.has(entry)) {
      problems.push(`declaredLicenses entry for ${entry.name}@${entry.version} is unused`);
    }
  }
  for (const entry of nestedLicenseFiles) {
    if (!usedNestedLicenseFiles.has(entry)) {
      problems.push(`nestedLicenseFiles entry for ${entry.name} is unused`);
    }
  }

  const standards = findStandardTexts(components);
  for (const id of Object.keys(standardTexts)) {
    if (!standards.some((standard) => standard.id === id)) {
      problems.push(`no shipped license file carries the standard ${id} text`);
    }
  }
  const found = new Set(standards.map((standard) => standard.id));

  const usedExceptions = new Set<Exception>();
  const usedWithoutText = new Set<(typeof withoutText)[number]>();
  const standardUsers = new Map<string, Set<Component>>();
  const useStandard = (id: string, component: Component) =>
    standardUsers.set(id, (standardUsers.get(id) ?? new Set()).add(component));
  const fileless = new Set<Component>();
  const missing: { component: Component; reason: string }[] = [];
  for (const component of components) {
    let expression: Expression;
    try {
      expression = canonical(parseExpression(component.license));
    } catch (error) {
      problems.push(`${describe(component)}: ${(error as Error).message}`);
      continue;
    }
    component.license = render(expression);
    component.expression = expression;
    const exception = exceptions.find(
      (entry) => sameComponent(component)(entry) && entry.license === component.license,
    );
    if (exception) usedExceptions.add(exception);
    else if (!permitted(expression)) {
      problems.push(`${describe(component)}: ${component.license} is not an allowed license`);
    }
    if (component.files.some((file) => file.license)) continue;
    const exempt = withoutText.find(sameComponent(component));
    if (exempt) {
      usedWithoutText.add(exempt);
      missing.push({ component, reason: exempt.reason });
      continue;
    }
    const chosen = standardChoice(expression, found);
    if (!chosen) {
      problems.push(`${describe(component)}: ships no license text and has no standard text`);
      continue;
    }
    fileless.add(component);
    for (const id of chosen) useStandard(id, component);
  }
  for (const entry of exceptions) {
    if (!usedExceptions.has(entry)) {
      problems.push(`exception for ${entry.ecosystem} ${entry.name} (${entry.license}) is unused`);
    }
  }
  for (const entry of withoutText) {
    if (!usedWithoutText.has(entry)) {
      problems.push(`withoutText entry for ${entry.ecosystem} ${entry.name} is unused`);
    }
  }

  const texts = new Map<string, TextEntry>();
  for (const component of components) {
    for (const file of component.files) {
      const reduced = reduce(file.text, standards);
      for (const id of reduced.uses) useStandard(id, component);
      const rest = collapse(reduced.text.replaceAll(/\[The standard [^\]]+ text\.\]/g, ""));
      if (!rest) continue;
      const hash = sha256(collapse(reduced.text));
      const entry = texts.get(hash) ?? { text: reduced.text, labels: new Set(), users: new Set() };
      entry.labels.add(basename(file.label));
      entry.users.add(component);
      texts.set(hash, entry);
    }
  }
  return { components, standards, standardUsers, fileless, texts: [...texts.values()], missing };
}

/**
 * The notices of every release (no artifact), or those one artifact ships: the components that
 * ship in what it covers, and only the texts and notes they need.
 */
function renderNotices(data: Notices, artifact?: Artifact): string {
  const scope = artifact ? new Set(covers[artifact]) : null;
  const inScope = (artifacts: Iterable<Artifact>) =>
    !scope || [...artifacts].some((shipped) => scope.has(shipped));
  const components = data.components.filter((component) => inScope(component.artifacts));
  const included = new Set(components);

  const lines: string[] = artifact
    ? [
        "# Third-party notices",
        "",
        `${artifactTitles[artifact][0]?.toUpperCase()}${artifactTitles[artifact].slice(1)} is Stoa's own code under the MIT License below, and includes`,
        "the third-party components after it, each under its own license. Generated by",
        "`tooling/licenses.ts` in the Stoa repository, which lists what every release ships in its",
        "THIRD_PARTY_NOTICES.md.",
        "",
        "## Stoa",
        "",
        // Recipients must keep this notice with every copy, so the artifact carries it verbatim.
        fenced(readFileSync(join(root, "LICENSE"), "utf8")),
        "",
      ]
    : [
        "# Third-party notices",
        "",
        "Generated by `mise run licenses` (`tooling/licenses.ts`) from `Cargo.lock`, `bun.lock`, the",
        "Android app's resolved dependencies and the script's asset list; do not edit. `mise run licenses:check` fails",
        "when it is out of date or a shipped component's license is outside the script's policy.",
        "",
        "It covers what Stoa's releases ship: the Server, Daemon and Desktop binaries; the Web build,",
        "which the Server image serves, Daemon releases carry for `stoa try` and the Android app",
        "bundles; and the Android app. Rust crates are those the binaries depend on for any target",
        "platform; npm packages are the production dependency closure of the Web and Android apps,",
        "with what the prebuilt bundles the Web serves embed; Android libraries are the Maven",
        "libraries Gradle resolves for the release APK. Each release ships the part that",
        "covers it, generated beside this file as `third_party/notices/<artifact>/THIRD_PARTY_NOTICES.md`;",
        "`{releaseRepository}` stands for the release repository of the distribution a build is made",
        "for (`distribution/README.md`), which the build puts in.",
        "",
      ];

  lines.push(
    "## Summary",
    "",
    `| License | ${ecosystems.map((e) => e.title).join(" | ")} | Total |`,
    `| --- | ${ecosystems.map(() => "---:").join(" | ")} | ---: |`,
  );
  const byLicense = new Map<string, Component[]>();
  for (const component of components) {
    byLicense.set(component.license, [...(byLicense.get(component.license) ?? []), component]);
  }
  for (const [license, users] of [...byLicense].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  )) {
    const expression = users[0]?.expression;
    const marked =
      expression && permitted(expression) && !permitted(expression, fileCopyleft)
        ? `${license} (file-level copyleft)`
        : license;
    const counts = ecosystems.map(
      (e) => users.filter((component) => component.ecosystem === e.id).length || "",
    );
    lines.push(`| ${cell(marked)} | ${counts.join(" | ")} | ${users.length} |`);
  }
  const totals = ecosystems.map((e) => components.filter((c) => c.ecosystem === e.id).length);
  lines.push(`| **Total** | ${totals.join(" | ")} | ${components.length} |`, "");

  const licenseNotes = exceptions.filter((entry) => components.some(sameComponent(entry)));
  if (licenseNotes.length) {
    lines.push(
      "## License notes",
      "",
      "Components under a license other than the permissive and file-level copyleft ones the",
      "rest use, and how Stoa meets it.",
      "",
    );
    for (const entry of licenseNotes) {
      lines.push(`- ${entry.ecosystem} ${entry.name} (${entry.license}): ${entry.reason}.`);
    }
    lines.push("");
  }

  const vendor = proprietary.filter((entry) => inScope(entry.artifacts));
  if (vendor.length) {
    lines.push(
      "## Components under their vendors' licenses",
      "",
      "These are binaries without source, under their vendor's license rather than an",
      "open-source one.",
      "",
    );
    for (const entry of vendor) {
      lines.push(
        `### ${entry.name}`,
        "",
        `Ships in ${entry.artifacts.join(", ")}. ${entry.statement}`,
        "",
      );
      if (entry.file) lines.push(fenced(readText(join(root, entry.file))), "");
    }
  }

  for (const ecosystem of ecosystems) {
    const listed = components.filter((component) => component.ecosystem === ecosystem.id);
    if (!listed.length) continue;
    const notes = listed.some((component) => component.note);
    lines.push(
      `## ${ecosystem.title}`,
      "",
      `| Name | Version | License | Ships in | Source |${notes ? " Notes |" : ""}`,
      `| --- | --- | --- | --- | --- |${notes ? " --- |" : ""}`,
    );
    for (const component of listed) {
      const columns = [
        component.name,
        component.version,
        component.license,
        sortedArtifacts(component.artifacts).join(", "),
        component.repository,
        ...(notes ? [component.note ?? ""] : []),
      ];
      lines.push(`| ${columns.map(cell).join(" | ")} |`);
    }
    lines.push("");
  }

  lines.push(
    "## License texts",
    "",
    "Each text is printed once, followed by the components that ship it. Where a file contains",
    "one of the standard texts under Standard license texts, that part is printed there instead.",
    "",
  );
  let number = 0;
  for (const entry of data.texts) {
    const users = [...entry.users].filter((user) => included.has(user));
    if (!users.length) continue;
    number++;
    lines.push(
      `### ${number}. ${[...entry.labels].sort().join(", ")}`,
      "",
      `Shipped by ${users.map(named).join(", ")}.`,
      "",
      fenced(entry.text),
      "",
    );
  }

  lines.push(
    "## Standard license texts",
    "",
    "Components that ship no license file are under the standard text of a license their",
    "expression allows, with their authors as the copyright holders; they are marked with *.",
    "",
  );
  for (const standard of data.standards) {
    const users = [...(data.standardUsers.get(standard.id) ?? [])]
      .filter((user) => included.has(user))
      .sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    if (artifact && !users.length) continue;
    const listed = users.map((c) => {
      if (!data.fileless.has(c)) return named(c);
      const authors = c.authors.map((author) => author.replace(/\s*<[^>]*>/, ""));
      return `${named(c)}*${authors.length ? ` (${authors.join(", ")})` : ""}`;
    });
    lines.push(
      `### ${standard.id}`,
      "",
      `Used by ${listed.join(", ") || "no shipped component"}.`,
      "",
      fenced(standard.text),
      "",
    );
  }

  const missing = data.missing.filter(({ component }) => included.has(component));
  if (missing.length) {
    lines.push("## Components without a license text", "");
    for (const { component, reason } of missing) {
      lines.push(`- ${component.name} (${component.license}): ${reason}.`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

if (process.argv.includes("--fetch-bundled")) {
  await fetchBundled();
  process.exit(0);
}
const check = process.argv.includes("--check");
const collected = collect();
const outputs = new Map<string, string>([[notices, renderNotices(collected)]]);
for (const artifact of Object.keys(covers) as Artifact[]) {
  outputs.set(artifactNotices(artifact), renderNotices(collected, artifact));
}
for (const [file, generated] of outputs) {
  const path = join(root, file);
  if (check) {
    const current = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (current !== generated) problems.push(`${file} is out of date; run mise run licenses`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, generated);
    console.log(`Wrote ${file} (${(Buffer.byteLength(generated) / 1024).toFixed(0)} KiB).`);
  }
}
if (existsSync(join(root, "third_party/notices"))) {
  const expected = new Set([...outputs.keys()]);
  for (const entry of readdirSync(join(root, "third_party/notices"), { recursive: true })) {
    const file = `third_party/notices/${String(entry).split(sep).join("/")}`;
    if (statSync(join(root, file)).isFile() && !expected.has(file)) {
      problems.push(`${file} is no artifact's notices; remove it`);
    }
  }
}
for (const problem of problems) console.error(problem);
if (problems.length) process.exit(1);
if (check) console.log("The notices are current and every shipped license is allowed.");
