import type { IdentityView } from "./api";

/**
 * The title an identity shows: the user's rename, then a title a person set in an Agent Pane's
 * own session (a rename there), then the title Stoa generated, then the title the agent made
 * up itself for its session. A generated title has a description; one without (a default label)
 * stands behind the agent's own title.
 */
export function shownTitle(identity: IdentityView | undefined): string | undefined {
  if (!identity) return undefined;
  const generated = identity.description ? identity.title : undefined;
  return (
    identity.manualTitle ||
    (identity.nativeTitleNamed ? identity.nativeTitle : undefined) ||
    generated ||
    identity.nativeTitle ||
    identity.title ||
    undefined
  );
}

/** Removes the nearest repeated ancestor from a navigation label. */
export function navigationRowTitle(
  title: string,
  workspaceTitle: string,
  tabTitle?: string,
): string {
  const ancestors =
    tabTitle === undefined
      ? [workspaceTitle]
      : [tabTitle, navigationRowTitle(tabTitle, workspaceTitle), workspaceTitle];
  if (ancestors.includes(title)) return title;
  for (const ancestor of ancestors) {
    const prefix = `${ancestor}: `;
    if (!title.startsWith(prefix)) continue;
    const remainder = title.slice(prefix.length);
    return remainder.trim() ? remainder : title;
  }
  return title;
}
