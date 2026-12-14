import {
  applySlashCommandReplacement,
  filterAndRankCommandAutocompleteEntries,
  filterInlineSkillCommandEntries,
  findActiveCommandToken,
  findActiveSlashCommand,
} from "@stoa/agent-core/command-token";
import { bestMatchIndex, inDrawnOrder } from "@stoa/agent-core/suggestion-navigation";
import { expect, test } from "vitest";

const catalog = [
  { source: "client", command: { name: "exit", aliases: ["quit", "q"], kind: "command" } },
  { source: "client", command: { name: "clear", aliases: ["new"], kind: "command" } },
  { source: "plugin", command: { name: "handoff", kind: "command" } },
  { source: "provider", command: { name: "compact", kind: "command" } },
  { source: "provider", command: { name: "review", kind: "skill" } },
  { source: "provider", command: { name: "memory-compact", kind: "command" } },
] as const;

const names = (query: string) =>
  inDrawnOrder(filterAndRankCommandAutocompleteEntries([...catalog], query)).map(
    ({ command }) => command.name,
  );

test("the default Enter choice is a provider command next to the composer", () => {
  const full = names("");
  expect(full).toEqual(["clear", "exit", "handoff", "memory-compact", "review", "compact"]);
  expect(full[bestMatchIndex(full.length)]).toBe("compact");
});

test("typing names and aliases picks the closest command across different sources", () => {
  const ranked = filterAndRankCommandAutocompleteEntries([...catalog], "comp");
  expect(ranked.map(({ command }) => command.name)).toEqual(["compact", "memory-compact"]);
  expect(names("q")).toEqual(["exit"]);
  expect(names("exit")).toEqual(["exit"]);
  const local = catalog.filter(({ source }) => source === "client");
  expect(filterAndRankCommandAutocompleteEntries(local, "")).toEqual([]);
  expect(filterAndRankCommandAutocompleteEntries(local, "ex")[0]?.command.name).toBe("exit");
});

test("inside a sentence only provider skills are offered", () => {
  const inline = filterInlineSkillCommandEntries([...catalog]);
  expect(inline.map(({ command }) => command.name)).toEqual(["review"]);
});

function tokenAt(marked: string) {
  const text = marked.replace("|", "");
  return { text, token: findActiveSlashCommand({ text, cursorIndex: marked.indexOf("|") }) };
}

test.each([
  ["/rev|", "start", "/review "],
  ["Use /rev| before publishing", "inline", "Use /review before publishing"],
  ["Use /rev|", "inline", "Use /review "],
] as const)(
  "selecting a suggestion completes the active token in %s",
  (prompt, position, result) => {
    const { text, token } = tokenAt(prompt);
    expect(token?.position).toBe(position);
    expect(token?.query).toBe("rev");
    expect(token?.end).toBe(prompt.indexOf("|"));
    expect(token && text.slice(token.start, token.end)).toBe("/rev");
    expect(
      token && applySlashCommandReplacement({ text, command: token, commandName: "review" }),
    ).toBe(result);
  },
);

test.each(["Use /review later|", "Read /tmp/build|", "Read /var/log/file|"])(
  "the command picker leaves an ordinary caret location alone in %s",
  (prompt) => {
    expect(tokenAt(prompt).token).toBeNull();
  },
);

test.each([
  ["Use $spe| here", "inline", "Use $speech here"],
  ["$spe|", "start", "$speech "],
] as const)(
  "a Codex skill is mentioned with $ as its CLI does in %s",
  (marked, position, result) => {
    const text = marked.replace("|", "");
    const token = findActiveCommandToken(text, marked.indexOf("|"), "codex");
    expect(token?.position).toBe(position);
    expect(token?.sigil).toBe("$");
    expect(
      token && applySlashCommandReplacement({ text, command: token, commandName: "speech" }),
    ).toBe(result);
  },
);

test("Codex lists no commands for a slash inside a message, other agents still do", () => {
  const marked = "Use /spe|";
  const text = marked.replace("|", "");
  const at = marked.indexOf("|");
  expect(findActiveCommandToken(text, at, "codex")).toBeNull();
  expect(findActiveCommandToken(text, at, "claude")?.sigil).toBe("/");
  expect(findActiveCommandToken("/comp", 5, "codex")?.position).toBe("start");
  expect(findActiveCommandToken("costs $5", 8, "claude")).toBeNull();
});
