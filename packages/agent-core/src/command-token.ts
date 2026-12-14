import { compareRanks, type Rank, rankFields } from "./text-search";

type CommandSource = "provider" | "plugin" | "client";
type Candidate = {
  source: CommandSource;
  command: { name: string; aliases?: readonly string[]; kind?: string };
};

type SlashCommandPosition = "start" | "inline";
/** What a token starts with: `/` for a command, `$` for a Codex skill mention. */
export type CommandSigil = "/" | "$";
export type SlashCommandRange = {
  start: number;
  end: number;
  query: string;
  position: SlashCommandPosition;
  sigil: CommandSigil;
};

export function filterAndRankCommandAutocompleteEntries<Entry extends Candidate>(
  options: readonly Entry[],
  query: string,
): Entry[] {
  const text = query.trim().toLowerCase();
  if (!text) {
    const sections: Record<CommandSource, Entry[]> = { provider: [], plugin: [], client: [] };
    for (const option of options) sections[option.source].push(option);
    // An empty search should never default to an immediate local action.
    if (!sections.provider.length && !sections.plugin.length) return [];
    return sections.provider.concat(sections.plugin, sections.client);
  }

  const matches: [Entry, Rank][] = [];
  for (const option of options) {
    const { name, aliases } = option.command;
    const rank = rankFields(text, [name, ...(aliases ?? [])]);
    if (rank) matches.push([option, rank]);
  }
  matches.sort(
    ([a, aRank], [b, bRank]) =>
      compareRanks(aRank, bRank) || a.command.name.localeCompare(b.command.name),
  );
  return matches.map(([entry]) => entry);
}

export function filterInlineSkillCommandEntries<Entry extends Candidate>(
  options: readonly Entry[],
) {
  return options.filter(({ source, command }) => source === "provider" && command.kind === "skill");
}

export function findActiveSlashCommand({
  text,
  cursorIndex,
  sigil = "/",
}: {
  text: string;
  cursorIndex: number;
  sigil?: CommandSigil;
}): SlashCommandRange | null {
  const end = Math.min(text.length, Math.max(0, cursorIndex));
  const prefix = text.slice(0, end);
  const start = prefix.lastIndexOf(sigil);
  if (start < 0) return null;
  if (start > 0 && !/\s/.test(prefix.charAt(start - 1))) return null;
  const query = prefix.slice(start + 1);
  if (/[\s"']/.test(query)) return null;
  return { start, end, query, position: start > 0 ? "inline" : "start", sigil };
}

export function applySlashCommandReplacement({
  text,
  command,
  commandName,
}: {
  text: string;
  command: SlashCommandRange;
  commandName: string;
}) {
  const suffix = command.end === text.length ? " " : text.slice(command.end);
  return `${text.slice(0, command.start)}${command.sigil}${commandName}${suffix}`;
}

/**
 * The command or skill token at the cursor. Codex's CLI mentions a skill with `$` anywhere and has
 * no `/` inside a message.
 */
export function findActiveCommandToken(
  text: string,
  cursorIndex: number,
  provider: string | undefined,
): SlashCommandRange | null {
  if (provider !== "codex") return findActiveSlashCommand({ text, cursorIndex });
  const skill = findActiveSlashCommand({ text, cursorIndex, sigil: "$" });
  if (skill) return skill;
  const command = findActiveSlashCommand({ text, cursorIndex });
  return command?.position === "start" ? command : null;
}
