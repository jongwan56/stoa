/**
 * Context a person attached for an agent outside its composer (review comments, browser
 * elements, pull requests), held by scope: a workspace or one draft. Composers of a scope show
 * and send its context; whoever owns a scope clears it.
 */
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import { signal } from "@stoa/view/reactive";

type Attachment = ContextAttachment;
type Scopes = Readonly<Record<string, readonly Attachment[]>>;

const none: readonly Attachment[] = [];

/** Every scope's context, by scope key. */
export const contextAttachmentScopes = signal<Scopes>({});

/** The scope of a workspace, by its id or else by its directory. */
export function workspaceContextScope(input: {
  serverId: string;
  workspaceId?: string | null;
  cwd: string;
}): string {
  const host = encodeURIComponent(input.serverId.trim());
  const workspace = input.workspaceId?.trim();
  if (workspace)
    return `workspace-attachments:server=${host}:workspace=${encodeURIComponent(workspace)}`;
  const trimmed = input.cwd.trim();
  const directory = trimmed === "/" ? trimmed : trimmed.replace(/\/+$/, "");
  return `workspace-attachments:server=${host}:cwd=${encodeURIComponent(directory)}`;
}

/** The scope of one draft. */
export function draftContextScope(draftId: string): string {
  return `workspace-attachments:draft=${encodeURIComponent(draftId.trim())}`;
}

/** The draft's scope, or `""` (no scope) without a draft id. */
export function draftAttachmentScopeKey(draftId: string | null | undefined): string {
  return draftId?.trim() ? draftContextScope(draftId) : "";
}

/** The context of one scope. */
export function contextAttachments(scopeKey: string): readonly Attachment[] {
  return contextAttachmentScopes()[scopeKey] ?? none;
}

/** Replaces a scope's context; an empty list removes the scope. */
export function setContextAttachments(scopeKey: string, attachments: readonly Attachment[]): void {
  const all = contextAttachmentScopes.peek();
  const current = all[scopeKey] ?? none;
  if (sameItems(current, attachments)) return;
  const next = { ...all };
  if (attachments.length) next[scopeKey] = attachments;
  else delete next[scopeKey];
  contextAttachmentScopes.set(next);
}

export function clearContextAttachments(scopeKey: string): void {
  setContextAttachments(scopeKey, none);
}

/** Removes, from every scope, the attachments `drop` picks. */
export function dropContextAttachments(drop: (attachment: Attachment) => boolean): void {
  const all = contextAttachmentScopes.peek();
  let next: Record<string, readonly Attachment[]> | undefined;
  for (const [scope, attachments] of Object.entries(all)) {
    const kept = attachments.filter((attachment) => !drop(attachment));
    if (kept.length === attachments.length) continue;
    next ??= { ...all };
    if (kept.length) next[scope] = kept;
    else delete next[scope];
  }
  if (next) contextAttachmentScopes.set(next);
}

/** Forgets every scope, for tests. */
export function resetContextAttachments(): void {
  contextAttachmentScopes.set({});
}

function sameItems(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** The context of `scopeKeys`, in their order; blank keys hold nothing. */
export function collectContextAttachments(scopeKeys: readonly string[]): Attachment[] {
  return scopeKeys.flatMap((key) => (key.trim() ? contextAttachments(key.trim()) : none));
}
