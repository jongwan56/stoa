import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { servedWebFingerprint } from "../build-identity";

test("the build identity covers public HTML and assets while the two identity files can vary", () => {
  const root = mkdtempSync(join(tmpdir(), "stoa-web-identity-"));
  try {
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets/main.js"), "export {}");
    writeFileSync(join(root, "html-preview-frame.html"), "<title>Old</title>");
    const original = servedWebFingerprint(root);
    writeFileSync(join(root, "index.html"), "<meta content='changed'>");
    writeFileSync(join(root, "build-info.json"), '{"version":"2.0.0"}');
    expect(servedWebFingerprint(root)).toBe(original);
    writeFileSync(join(root, "html-preview-frame.html"), "<title>New</title>");
    const withNewHtml = servedWebFingerprint(root);
    expect(withNewHtml).not.toBe(original);
    writeFileSync(join(root, "assets/main.js"), "export const changed = true");
    expect(servedWebFingerprint(root)).not.toBe(withNewHtml);
  } finally {
    rmSync(root, { recursive: true });
  }
});
