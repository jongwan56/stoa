import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

const webRequire = createRequire(new URL("./package.json", import.meta.url));
const packagePath = webRequire.resolve("pdfjs-dist/package.json");
const packageRoot = dirname(packagePath);
const { version } = JSON.parse(readFileSync(packagePath, "utf8")) as { version: string };
export const pdfjsAssetBase = `/pdfjs/${version}/`;

/** PDF.js fetches resources by their original names. Keep them on our origin, versioned with
 * the lazily loaded renderer and worker, including the CMaps and fonts Korean PDFs need. */
export function pdfjsAssets(): Plugin {
  const assets = new Map<string, string>();
  for (const directory of ["cmaps", "standard_fonts", "wasm", "iccs"])
    for (const name of readdirSync(join(packageRoot, directory)))
      assets.set(`${pdfjsAssetBase}${directory}/${name}`, join(packageRoot, directory, name));
  return {
    name: "stoa-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = request.url?.split("?")[0] ?? "";
        const file = assets.get(pathname);
        if (!file) return next();
        response.setHeader(
          "Content-Type",
          file.endsWith(".wasm")
            ? "application/wasm"
            : file.endsWith(".js")
              ? "text/javascript"
              : "application/octet-stream",
        );
        response.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [url, file] of assets)
        this.emitFile({ type: "asset", fileName: url.slice(1), source: readFileSync(file) });
    },
  };
}
