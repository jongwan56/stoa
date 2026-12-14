import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { agentWebPlugin } from "../../tooling/agent/vite";
import { servedWebFingerprint } from "./build-identity";
import { pdfjsAssetBase, pdfjsAssets } from "./pdfjs-assets";

function readCargoWorkspaceVersion(): string {
  try {
    const cargo = readFileSync(new URL("../../Cargo.toml", import.meta.url), "utf8");
    return (
      cargo.split("[workspace.package]")[1]?.match(/version\s*=\s*"([^"]+)"/)?.[1] ?? "unknown"
    );
  } catch {
    return "unknown";
  }
}

/** The release repository of the distribution being built (distribution/README.md). */
function releaseRepository(): string {
  const chosen = process.env.STOA_DISTRIBUTION?.trim() || "distribution/official.json";
  if (!/^distribution\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(chosen)) {
    throw new Error(
      `STOA_DISTRIBUTION ${JSON.stringify(chosen)} must name a file in distribution/`,
    );
  }
  const config = JSON.parse(readFileSync(new URL(`../../${chosen}`, import.meta.url), "utf8"));
  if (typeof config.releaseRepository !== "string" || !config.releaseRepository) {
    throw new Error(`${chosen} names no releaseRepository`);
  }
  return config.releaseRepository;
}

const version = process.env.STOA_RELEASE_VERSION ?? readCargoWorkspaceVersion();
let commit = process.env.STOA_BUILD_COMMIT ?? null;
if (!commit) {
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    /* source archive without supplied identity */
  }
}
if (commit === "unknown") commit = null;
const build = { version, commit };
/** Stands in the page for the build identity until the bundle it describes is complete. */
const BUILD_PLACEHOLDER = "__STOA_BUILD__";
/** Whether this run writes the Web that is deployed, as opposed to the dev server or a test. */
let bundling = false;

export default defineConfig({
  define: {
    // The dev server and tests have no built page to read their identity from. Serialized twice
    // on purpose: Vite inlines a JSON string literal and Vitest exposes the same string on
    // import.meta.env, so `parseBuild` sees identical input either way.
    "import.meta.env.STOA_BUILD": JSON.stringify(JSON.stringify(build)),
    "import.meta.env.STOA_PDFJS_ASSET_BASE": JSON.stringify(pdfjsAssetBase),
    global: "globalThis",
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"),
  },
  plugins: [
    pdfjsAssets(),
    agentWebPlugin(),
    tailwindcss(),
    {
      // The page carries its build identity in a `stoa-build` meta tag, and `build-info.json`
      // gives the Server the same identity. It stays out of the scripts on purpose: the version
      // and commit change with every release, and a release that changes nothing in the Web then
      // serves byte-identical scripts, which browsers keep from their cache. The fingerprint is
      // a hash of everything else the build serves, so two releases with the same fingerprint
      // serve the same Web.
      name: "stoa-build-identity",
      config(_, { command }) {
        bundling = command === "build" && !process.env.VITEST;
        // The deployed scripts carry no build identity; the page does.
        return bundling ? { define: { "import.meta.env.STOA_BUILD": "null" } } : {};
      },
      transformIndexHtml() {
        if (!bundling) return [];
        return [
          {
            tag: "meta",
            attrs: { name: "stoa-build", content: BUILD_PLACEHOLDER },
            injectTo: "head",
          },
        ];
      },
    },
    {
      name: "stoa-build-info",
      writeBundle: {
        order: "post",
        sequential: true,
        handler({ dir }) {
          if (!dir) this.error("Web build has no output directory");
          const index = join(dir, "index.html");
          const page = readFileSync(index, "utf8");
          if (!page.includes(BUILD_PLACEHOLDER))
            this.error("index.html does not carry the build identity");
          const identity = JSON.stringify({ ...build, fingerprint: servedWebFingerprint(dir) });
          writeFileSync(
            index,
            page.replace(
              BUILD_PLACEHOLDER,
              identity.replaceAll("&", "&amp;").replaceAll('"', "&quot;"),
            ),
          );
          writeFileSync(join(dir, "build-info.json"), identity);
        },
      },
    },
    {
      // The third-party notices `tooling/licenses.ts` generates for the Web build, and beside them
      // the notices of the copyleft components it carries: libheif (LGPL), loaded only to convert
      // a HEIC image, with its license; elkjs (used under the EPL) in Mermaid's bundle; and
      // pdf.js's Liberation Sans fonts (GPL). The notices name the distribution's release
      // repository, where the corresponding sources are. A missing file fails the build.
      name: "stoa-library-notices",
      generateBundle() {
        const notice = (path: string) =>
          readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replaceAll(
            "{releaseRepository}",
            releaseRepository(),
          );
        const libheif = pathToFileURL(
          createRequire(import.meta.url).resolve("libheif-js/package.json"),
        );
        for (const [name, source] of [
          ["THIRD_PARTY_NOTICES.md", notice("third_party/notices/web/THIRD_PARTY_NOTICES.md")],
          ["libheif-NOTICE.txt", notice("third_party/libheif/NOTICE")],
          // libheif's COPYING: the LGPL with the GPL it refers to.
          ["libheif-LICENSE.txt", readFileSync(new URL("libheif-wasm/LICENSE", libheif))],
          ["elkjs-NOTICE.txt", notice("third_party/elkjs/NOTICE")],
          ["liberation-NOTICE.txt", notice("third_party/liberation/NOTICE")],
        ] as const)
          this.emitFile({ type: "asset", fileName: `third-party/${name}`, source });
      },
    },
  ],
  // JSX is Stoa's view runtime's.
  oxc: { jsx: { runtime: "automatic", importSource: "@stoa/view" } },
  optimizeDeps: {
    include: [
      "@stoa/agent-protocol > semver/functions/satisfies.js",
      "@stoa/agent-protocol > semver/functions/parse.js",
      "@stoa/agent-protocol > semver/ranges/valid.js",
    ],
    rolldownOptions: {
      plugins: [agentWebPlugin()],
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": process.env.STOA_DEV_SERVER_URL ?? "http://127.0.0.1:57321",
      "/ws": {
        target: (process.env.STOA_DEV_SERVER_URL ?? "http://127.0.0.1:57321").replace(
          /^http/,
          "ws",
        ),
        ws: true,
      },
    },
  },
});
