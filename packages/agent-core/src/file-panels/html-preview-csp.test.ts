import { withPreviewCsp } from "@stoa/agent-core/preview-content";
import { expect, test } from "vitest";

test.each([
  "<!doctype html><h1>File preview</h1>",
  "\uFEFF<p>Öffnen</p>",
  `${"<!--".repeat(10_000) + '"'.repeat(10_000)}<main>Notes</main>`,
  "<p>A test</p><script>console.log('preview')</script>",
])("the sandbox's policy is emitted before the original document", (source) => {
  const body = source.replace(/^\uFEFF/, "");
  const wrapped = withPreviewCsp(source);
  const policy = wrapped.slice(0, -body.length);
  expect(policy).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
  expect(wrapped.slice(policy.length)).toBe(body);
});

test("only the expected document-local resources are enabled by the preview policy", () => {
  const [prefix] = withPreviewCsp("<main></main>").split("<main>");
  if (!prefix) throw new Error("expected CSP prefix");
  for (const name of [
    "default-src",
    "connect-src",
    "form-action",
    "base-uri",
    "frame-src",
    "object-src",
  ]) {
    expect(prefix).toContain(`${name} 'none'`);
  }
  for (const name of ["script-src", "style-src"])
    expect(prefix).toContain(`${name} 'unsafe-inline'`);
  for (const name of ["script-src", "img-src", "connect-src"]) {
    expect(prefix.match(new RegExp(`${name}[^;\\"]*`))?.[0]).not.toContain("https:");
  }
});
