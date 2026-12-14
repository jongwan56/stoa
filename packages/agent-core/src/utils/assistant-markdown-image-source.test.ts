import { localImagePath } from "@stoa/agent-core/attachment-source";
import { assistantMarkdown } from "@stoa/agent-core/conversation-clipboard";
import { expect, test } from "vitest";
import { resolveAssistantImageSource } from "./assistant-image-source";

const root = "/work/report";
const relative = "New figures/서울/graph.png";
const absolute = `${root}/${relative}`;

test.each([
  [`<${absolute}>`, absolute],
  [encodeURI(absolute), absolute],
  [`<${relative}>`, relative],
  [encodeURI(relative), relative],
  [`file://${encodeURI(absolute)}`, absolute],
  [`${root}/graph%2520v2.png`, `${root}/graph%20v2.png`],
])("the clipboard diagram parser can resolve the local image %s", (destination, expected) => {
  const parsed = assistantMarkdown().parseInline(`![Chart](${destination})`, {});
  const source = parsed[0]?.children?.find(({ type }) => type === "image")?.attrGet("src");
  expect(typeof source).toBe("string");
  expect(
    resolveAssistantImageSource({
      source: localImagePath(String(source), { decodeHref: true }),
      workspaceRoot: root,
    }),
  ).toEqual({ kind: "file_rpc", cwd: root, path: expected });
});
