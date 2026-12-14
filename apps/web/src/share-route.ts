import type { WorkScreenTarget } from "@/agent";

/** A URL either admits a guest, shows the share, or names a tab-to-tab handoff. */
export type ShareRoute =
  | { kind: "link"; token: string }
  | { kind: "conversation"; shareId: string }
  | { kind: "handoff"; shareId: string; handoffId: string };

export type SharedWorkTarget = Extract<WorkScreenTarget, { kind: "file" | "files" }>;

export type ShareTarget =
  | { kind: "subagent"; subagentId: string }
  | { kind: "work"; cwd: string; target: SharedWorkTarget }
  | { kind: "fork"; shareId: string };

export type SharedPaneRoute =
  | Extract<ShareRoute, { kind: "conversation" }>
  | (Exclude<ShareTarget, { kind: "fork" }> & { shareId: string });

const SHARE_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SHARE_PAGE = new RegExp(`^/shares/(${SHARE_ID})(?:/open/([A-Za-z0-9_-]{22}))?$`);

export function shareRoute(
  { pathname }: { pathname: string } = window.location,
): ShareRoute | null {
  const link = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(pathname);
  if (link?.[1]) return { kind: "link", token: link[1] };
  const page = SHARE_PAGE.exec(pathname);
  const shareId = page?.[1];
  if (!shareId) return null;
  const handoffId = page[2];
  return handoffId ? { kind: "handoff", shareId, handoffId } : { kind: "conversation", shareId };
}
