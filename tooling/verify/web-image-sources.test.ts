import { describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copiedSources, covers, missingFromImage } from "./web-image-sources";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("web image sources", () => {
  test("reads only the web-source stage's COPY sources", () => {
    const dockerfile = [
      "FROM base AS web-deps",
      "COPY package.json ./",
      "FROM web-deps AS web-source",
      "COPY apps/web apps/web",
      "COPY apps/daemon/src/e2e/*.json apps/daemon/src/e2e/",
      "COPY --from=other /x /x",
      "FROM rust AS rust-source",
      "COPY crates crates",
    ].join("\n");
    expect(copiedSources(dockerfile)).toEqual(["apps/web", "apps/daemon/src/e2e/*.json"]);
  });

  test("matches files, directories and globs", () => {
    expect(covers("packages", "packages/view/src/index.ts")).toBe(true);
    expect(covers("apps/daemon/src/e2e/*.json", "apps/daemon/src/e2e/new.json")).toBe(true);
    expect(covers("apps/daemon/src/e2e/vectors.json", "apps/daemon/src/e2e/new.json")).toBe(false);
  });

  test("the Server image copies every file the Web source imports from outside apps/web", () => {
    expect(missingFromImage(root)).toEqual([]);
  });
});
