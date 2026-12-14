import path from "node:path";
import type { Plugin } from "vite";
import { root } from "./root";

const coreSource = path.join(root, "packages/agent-core/src");
const coreImporter = path.join(coreSource, "highlight/index.ts");
const webRoot = path.join(root, "apps/web/src");

/** The Agent core's module a specifier names: `@stoa/agent-core/<path>` is `src/<path>`. */
function corePath(specifier: string): string {
  return path.join(coreSource, specifier.slice("@stoa/agent-core".length));
}

/** Shares Agent core modules and CodeMirror identities across the Vite entry points. */
export function agentWebPlugin(): Plugin {
  return {
    name: "stoa-agent-web",
    enforce: "pre",
    async resolveId(specifier, importer) {
      // CodeMirror extensions use class identity. The editor, its extensions and the syntax
      // packages must resolve the same state/view instances in dev and production: the Agent
      // core's, which holds the extensions and the syntax packages.
      if (specifier === "@codemirror/state" || specifier === "@codemirror/view")
        return this.resolve(specifier, coreImporter, { skipSelf: true });
      if (specifier === "@stoa/agent-core" || specifier.startsWith("@stoa/agent-core/"))
        return this.resolve(corePath(specifier), importer, { skipSelf: true });
      if (specifier.startsWith("@/"))
        return this.resolve(path.join(webRoot, specifier.slice(2)), importer, { skipSelf: true });
    },
  };
}
