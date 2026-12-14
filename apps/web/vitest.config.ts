import { defineConfig, mergeConfig } from "vitest/config";
import web from "./vite.config";

export default mergeConfig(
  web,
  defineConfig({
    ssr: { resolve: { mainFields: ["module", "main"] } },
    test: {
      setupFiles: ["./src/test-platform.ts"],
      // Deployment validation shares a loaded host with other builds and runs the App tests many
      // times slower than a laptop. A test that outlives its timeout keeps running into the next
      // test's fresh App and fails the rest of its file, so slow runs get room instead.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  }),
);
