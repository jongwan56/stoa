import {
  applyFileMentionReplacement,
  findActiveFileMention,
  formatQuotedFileMentionPath,
} from "@stoa/agent-core/file-mention";
import { expect, test } from "vitest";

function locate(prompt: string) {
  const cursorIndex = prompt.indexOf("|");
  const text = prompt.replace("|", "");
  return { text, token: findActiveFileMention({ text, cursorIndex }) };
}

test.each([
  ["@지침/초|", "지침/초"],
  ['Inspect "@settings/loc|" then report back', "settings/loc"],
  ["For <jobs+ci@project.example> open @README|", "README"],
])("the insertion point in %s locates the active workspace path", (prompt, query) => {
  const { text, token } = locate(prompt);
  expect(token?.query).toBe(query);
  expect(token && text.slice(token.start, token.end)).toBe(`@${query}`);
  expect(token?.end).toBe(prompt.indexOf("|"));
});

test.each([
  "Check @README later|",
  "@ |",
  "<team+news@project.example>|",
  "admin@project.example|",
  "bot+@project.example|",
  "bot+news@project.example|",
  "Show @tag<value>| later",
  "Show @tag>|",
])("autocomplete leaves ordinary text untouched at the caret in %s", (prompt) => {
  expect(locate(prompt).token).toBeNull();
});

test("completing a path inserts the escaped filename and preserves the rest of the prompt", () => {
  const { text, token } = locate("Open @docs/re| beside package.json");
  const path = 'docs/release "draft".md';
  const quoted = '"docs/release \\"draft\\".md"';
  expect(formatQuotedFileMentionPath(path)).toBe(quoted);
  expect(token && applyFileMentionReplacement({ text, mention: token, relativePath: path })).toBe(
    `Open ${quoted} beside package.json`,
  );
});
