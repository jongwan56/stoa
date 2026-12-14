import path from "node:path";
import type { PluginOption } from "vite";
import web from "../../apps/web/vitest.config";
import {
  defineConfig,
  mergeConfig,
} from "../../packages/agent-core/node_modules/vitest/dist/config.js";
import { root } from "./root";
import { agentWebPlugin } from "./vite";

const config = mergeConfig(
  web,
  defineConfig({
    root: path.join(root, "packages/agent-core"),
    test: {
      environment: "jsdom",
      setupFiles: [path.join(root, "apps/web/src/test-platform.ts")],
      maxWorkers: 2,
      dir: path.join(root, "packages"),
      include: ["agent-core/src/**/*.test.{ts,tsx}"],
    },
  }),
);

// The Web config names its setup file relative to apps/web; here the root is the Agent core.
if (config.test) config.test.setupFiles = [path.join(root, "apps/web/src/test-platform.ts")];
config.plugins = config.plugins?.map((plugin: PluginOption) =>
  plugin && typeof plugin === "object" && "name" in plugin && plugin.name === "stoa-agent-web"
    ? agentWebPlugin()
    : plugin,
);
export default config;
