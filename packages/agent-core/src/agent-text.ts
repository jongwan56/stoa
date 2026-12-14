import {
  formatAgentModeLabel,
  formatThinkingOptionLabel,
} from "@stoa/agent-core/agent-controls/labels";
import { hasText, said, text } from "@stoa/agent-core/i18n/text";
import type { AgentText } from "@stoa/agent-protocol/agent-types";

const KIND = /^[A-Za-z][\w-]*(\.[A-Za-z][\w-]*)*$/;

type Params = Record<string, string | number>;

/** Kinds whose parts come and go, said by joining the parts the runtime sent. */
const COMPOSED: Record<string, (params: Params) => string | null> = {
  // A provider subagent's facts: its title and model as sent, its effort level as the thinking
  // control names it, and its token count.
  "subagent.facts": (params) => {
    const parts: string[] = [];
    if (typeof params.title === "string") parts.push(params.title);
    if (typeof params.model === "string") parts.push(params.model);
    if (typeof params.effort === "string") {
      parts.push(formatThinkingOptionLabel({ id: params.effort }));
    }
    if (typeof params.tokens === "number" && params.tokens > 0) {
      parts.push(text("agentText.subagent.tokens", { tokens: compactCount(params.tokens) }));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  },
  // Codex's usage warning: the share left and the limit's window as the App names it.
  "codex.rateLimitWarning": (params) => {
    const limitKey = `agentText.codex.rateLimit.limits.${params.limit}`;
    if (typeof params.remaining !== "number" || typeof params.limit !== "string") return null;
    if (!/^[\w-]+$/.test(params.limit) || !hasText(limitKey)) return null;
    return text("agentText.codex.rateLimit.warning", {
      remaining: params.remaining,
      limit: text(limitKey),
    });
  },
  // A finished Codex hook: its outcome in the App's language, then what it said as sent.
  "codex.hook": (params) => {
    const { outcome, detail } = params;
    if (typeof outcome !== "string" || !/^\w+$/.test(outcome)) return null;
    const key = `agentText.codex.hook.${outcome}`;
    if (!hasText(key)) return null;
    const said = typeof detail === "string" ? detail : "";
    if (outcome === "message") return `${text(key)} · ${said}`;
    return said ? `${text(key)}\n${said}` : text(key);
  },
  // A round of Claude Code's Stop hooks: how many ran in the App's language, then what they
  // reported as sent.
  "claude.stopHooks": (params) => {
    const { count, detail } = params;
    if (typeof count !== "number") return null;
    const heading = text("agentText.claude.stopHooks", { count });
    return typeof detail === "string" && detail ? `${heading}\n${detail}` : heading;
  },
  // The goal `/goal` shows Codex's: its facts under their names, its status as the App names it,
  // then the commands that change it.
  "codex.command.goalShown": (params) => {
    const { status } = params;
    if (typeof status !== "string" || !/^\w+$/.test(status)) return null;
    const label = `agentText.codex.command.goalStatus.${status}`;
    if (!hasText(label)) return null;
    const line = (name: string, values: Params) =>
      text(`agentText.codex.command.goalShown.${name}`, values);
    const lines = [line("title", {}), line("status", { status: text(label) })];
    for (const name of ["objective", "time", "tokens", "budget"])
      if (params[name] !== undefined) lines.push(line(name, { [name]: params[name] }));
    lines.push("", line("commands", { commands: params.commands ?? "" }));
    return lines.join("\n");
  },
  // Claude Code's "don't ask again" for a file tool: each of the session's grants it makes, joined
  // as the terminal joins them.
  "claude.approval.session": (params) => {
    const parts = (["acceptEdits", "directories", "reads"] as const)
      .filter((part) => params[part] !== undefined)
      .map((part) => text(`agentText.claude.approval.session.${part}`, params));
    return parts.length > 0 ? parts.join("; ") : null;
  },
  // A failed turn: the runtime's fallback words (an `error` kind) in the App's language, then the
  // exit code and the provider's diagnostic as sent.
  turnFailed: (params) => {
    const error = params.error;
    if (typeof error !== "string" || !KIND.test(error)) return null;
    const key = `agentText.${error}`;
    if (!hasText(key)) return null;
    const parts = [text(key)];
    if (typeof params.code === "string") {
      parts.push(text("agentText.turnFailed.code", { code: params.code }));
    }
    if (typeof params.diagnostic === "string") parts.push(params.diagnostic);
    return parts.join("\n\n");
  },
};

/** 512, or 1.2k: a count as the runtime writes it. */
function compactCount(value: number): string {
  if (value < 1000) return String(Math.round(value));
  return `${Math.round(value / 100) / 10}k`;
}

/** Areas of the Host's own catalogs (`crates/text/resources`), whose sentences a kind names by
 * full key, as `daemonAgents.recovery.reconnecting`. */
const HOST_AREAS = ["daemon.", "daemonAgents."];

/**
 * The words the runtime composed, in the App's language: the sentence its kind names under
 * `agentText` (or, for a Host sentence, by its full key), filled with its params, or the words the
 * runtime sent beside it when the App does not know the kind (an older App, a newer Host). A
 * `mode` param is a mode ID of `provider`, named as the mode control names it; `modeLabel` is the
 * runtime's name for it.
 */
export function agentText(
  spoken: AgentText | null | undefined,
  fallback: string,
  provider?: string,
): string {
  if (!spoken || !KIND.test(spoken.kind)) return fallback;
  const composed = Object.hasOwn(COMPOSED, spoken.kind) ? COMPOSED[spoken.kind] : undefined;
  if (composed) return composed(spoken.params ?? {}) ?? fallback;
  const host = HOST_AREAS.some((area) => spoken.kind.startsWith(area));
  const key = host ? spoken.kind : `agentText.${spoken.kind}`;
  const params: Params = { ...spoken.params };
  if (typeof params.mode === "string") {
    const label = typeof params.modeLabel === "string" ? params.modeLabel : undefined;
    params.mode = formatAgentModeLabel({ id: params.mode, label }, provider);
  }
  // A sentence whose params the runtime did not send is not a sentence.
  return said(key, params) ?? fallback;
}
