import { text } from "@/i18n/text";

const numberedWorkspace = /^Workspace ([1-9]\d*)$/;

/** Generated workspace names have a stable stored form for Daemon title detection. */
export function workspaceFallbackTitle(name: string) {
  const match = numberedWorkspace.exec(name);
  return match ? text("workspaces.numbered", { number: match[1] }) : name;
}

export function nextWorkspaceName(names: readonly string[]) {
  const used = new Set(
    names.flatMap((name) => {
      const match = numberedWorkspace.exec(name.trim());
      return match ? [Number(match[1])] : [];
    }),
  );
  let suffix = 1;
  while (used.has(suffix)) suffix += 1;
  return `Workspace ${suffix}`;
}
