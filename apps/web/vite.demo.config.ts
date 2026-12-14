import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, mergeConfig } from "vite";
import web from "./vite.config";

/** The address the demo is served under, such as `/stoa/` for a GitHub Pages project site. */
const base = process.env.STOA_DEMO_BASE ?? "/";
if (!/^\/(?:[^/]+\/)*$/.test(base))
  throw new Error(`STOA_DEMO_BASE must start and end with "/": ${base}`);

/** Where the build writes, as Vite resolves it. */
let outDir = "";

const PRODUCTION_ENTRY = '<script type="module" src="/src/main.tsx"></script>';

/** The Web app manifest names the app's addresses (its ID, start, scope and icons) from the
 * site's root, and Vite leaves the file as it is; the demo's installed app and icons live under
 * its base. Every value that starts with `/` is such an address. */
function underBase(path: string) {
  const rebase = (value: unknown): unknown => {
    if (typeof value === "string") return value.startsWith("/") ? base + value.slice(1) : value;
    if (Array.isArray(value)) return value.map(rebase);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebase(item)]));
    return value;
  };
  const manifest = rebase(JSON.parse(readFileSync(path, "utf8")));
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * The static demo of the Web app (`src/demo`): the same page with the demo's entry in place of the
 * production one, built into `dist-demo` for any static host. The production build never reads
 * this file, so none of the demo reaches it.
 */
export default mergeConfig(
  web,
  defineConfig({
    base,
    build: { outDir: "dist-demo", emptyOutDir: true },
    plugins: [
      {
        name: "stoa-demo-entry",
        transformIndexHtml: {
          order: "pre",
          handler(html) {
            if (!html.includes(PRODUCTION_ENTRY))
              throw new Error("index.html no longer loads /src/main.tsx the way the demo expects");
            return html.replace(
              PRODUCTION_ENTRY,
              '<script type="module" src="/src/demo/main.tsx"></script>',
            );
          },
        },
      },
      {
        // Static hosts answer an unknown path, such as a reloaded Settings page, with
        // `404.html`; it is the page itself, which reads its route from the address.
        name: "stoa-demo-routes",
        apply: "build",
        configResolved(config) {
          outDir = resolve(config.root, config.build.outDir);
        },
        closeBundle: {
          order: "post",
          handler() {
            copyFileSync(join(outDir, "index.html"), join(outDir, "404.html"));
            underBase(join(outDir, "site.webmanifest"));
          },
        },
      },
    ],
  }),
);
