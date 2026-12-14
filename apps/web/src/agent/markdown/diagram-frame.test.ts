import { expect, test } from "vitest";
import { diagramDocument } from "./diagram-frame";

test("the diagram page runs only its own two scripts and reaches nothing outside", () => {
  const page = diagramDocument("https://pane.test/agent/1", "n0nce");
  const policy =
    page.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1]?.split("; ") ??
    [];
  expect(policy).toEqual(
    expect.arrayContaining([
      "default-src 'none'",
      "script-src 'nonce-n0nce'",
      "img-src data: blob:",
      "font-src 'none'",
      "frame-src 'none'",
      "connect-src 'none'",
    ]),
  );
  expect(page.match(/<script /g)).toHaveLength(2);
  expect(page.match(/<script nonce="n0nce"/g)).toHaveLength(2);
  // Mermaid comes from the Pane's own origin.
  expect(page).toMatch(/<script nonce="n0nce" src="https:\/\/pane\.test\//);
});
