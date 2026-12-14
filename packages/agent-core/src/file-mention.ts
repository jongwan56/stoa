export type FileMentionRange = { start: number; end: number; query: string };

export function findActiveFileMention({
  text,
  cursorIndex,
}: {
  text: string;
  cursorIndex: number;
}): FileMentionRange | null {
  const end = Math.min(text.length, Math.max(0, cursorIndex));
  const before = text.slice(0, end);
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const character = before.charAt(index);
    if (/[\s"'<>]/.test(character)) break;
    if (character === "@" && !/[\w+]/.test(before.charAt(index - 1))) {
      return { start: index, end, query: before.slice(index + 1) };
    }
  }
  return null;
}

export function formatQuotedFileMentionPath(path: string) {
  return `"${path.replaceAll('"', '\\"')}"`;
}

export function applyFileMentionReplacement({
  text,
  mention,
  relativePath,
}: {
  text: string;
  mention: FileMentionRange;
  relativePath: string;
}) {
  return `${text.slice(0, mention.start)}${formatQuotedFileMentionPath(relativePath)}${text.slice(mention.end)}`;
}
