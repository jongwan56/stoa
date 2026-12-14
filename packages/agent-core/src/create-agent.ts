import type { TrayAttachment } from "@stoa/agent-core/attachments/types";
import { attachmentsToSend } from "@stoa/agent-core/composer/attachments/submit";
import { text } from "@stoa/agent-core/i18n/text";
import { createUserMessage, type UserMessageImageAttachment } from "@stoa/agent-core/transcript";
import type { AgentAttachment, AgentReport } from "@stoa/agent-protocol/pane-wire";
import { signal } from "@stoa/view/reactive";
import type { PaneModel } from "./pane-model";
import { toErrorMessage } from "./request-error";

/**
 * A draft's first prompt on its way to becoming an agent. It is `active` while the Host creates
 * the agent, `sent` once it exists until its Pane shows the Host's own copy of the prompt, and
 * `abandoned` when creation failed.
 */
export interface PendingCreateAttempt {
  draftId: string;
  serverId: string;
  workspaceId?: string;
  agentId: string | null;
  clientMessageId: string;
  text: string;
  timestamp: number;
  lifecycle: "active" | "abandoned" | "sent";
  errorMessage?: string;
  images?: UserMessageImageAttachment[];
  attachments?: AgentAttachment[];
}

/** The user row a pending first prompt shows until the Host's history arrives. */
export function firstPromptMessage(attempt: PendingCreateAttempt) {
  const { text, clientMessageId, images, attachments } = attempt;
  return createUserMessage({
    text,
    timestamp: new Date(attempt.timestamp),
    clientMessageId,
    images,
    attachments,
  });
}

/** The latest creation attempt of each draft, by draft id. */
export const createAttempts = signal<Readonly<Record<string, PendingCreateAttempt>>>({});

/** The attempt of `draftId`, read in a tracked scope to follow it. */
export function createAttempt(draftId: string): PendingCreateAttempt | undefined {
  return createAttempts()[draftId];
}

/** Records `attempt` unless the same draft is already being created on the same Host. */
function begin(attempt: PendingCreateAttempt): boolean {
  const current = createAttempts.peek()[attempt.draftId];
  if (current?.serverId === attempt.serverId && current.lifecycle !== "abandoned") return false;
  createAttempts.set({ ...createAttempts.peek(), [attempt.draftId]: attempt });
  return true;
}

function finish(attempt: PendingCreateAttempt, outcome: { agentId: string } | { error: string }) {
  const all = createAttempts.peek();
  // A newer attempt of the same draft replaced this one.
  if (all[attempt.draftId] !== attempt) return;
  const settled: PendingCreateAttempt =
    "agentId" in outcome
      ? { ...attempt, lifecycle: "sent", agentId: outcome.agentId }
      : {
          ...attempt,
          lifecycle: "abandoned",
          errorMessage: outcome.error,
          images: undefined,
          attachments: undefined,
        };
  createAttempts.set({ ...all, [attempt.draftId]: settled });
}

/** Whether a sent first prompt still stands in for the Host's history of `agentId`. */
export function awaitsHandoff(serverId: string, agentId: string): boolean {
  return Object.values(createAttempts()).some(
    (attempt) =>
      attempt.lifecycle === "sent" && attempt.serverId === serverId && attempt.agentId === agentId,
  );
}

/** Drops the sent first prompts of `agentId` once its Pane shows the Host's history. */
export function finishHandoff(serverId: string, agentId: string): void {
  const all = createAttempts.peek();
  const kept = Object.fromEntries(
    Object.entries(all).filter(
      ([, attempt]) =>
        attempt.lifecycle !== "sent" ||
        attempt.serverId !== serverId ||
        attempt.agentId !== agentId,
    ),
  );
  if (Object.keys(kept).length !== Object.keys(all).length) createAttempts.set(kept);
}

interface FirstPrompt {
  text: string;
  attachments: TrayAttachment[];
  cwd: string;
}

export interface PaneAgentCreation {
  draftId: string;
  serverId: string;
  workspaceId?: string;
  /** Why `prompt` cannot create the agent now, or null when it can. */
  validate(prompt: FirstPrompt): string | null;
  /** Asks the Host to create the agent with `attempt` as its first prompt, in `cwd`. */
  create(attempt: PendingCreateAttempt, cwd: string): Promise<AgentReport>;
  created(agent: AgentReport): void;
  /** The Pane that hands the first prompt over to the new agent's conversation. */
  model?: PaneModel | null;
}

/**
 * A draft's first send, for a view. One attempt per draft is under way at a time, kept in
 * `createAttempts` so a Composer drawn again finds it; the prompt stays shown until the new agent's
 * Pane has the Host's history. `failure` says why the last attempt could not create the agent.
 */
export function paneAgentCreation(input: PaneAgentCreation) {
  const refused = signal("");
  const mine = () => {
    const attempt = createAttempt(input.draftId);
    return attempt?.serverId === input.serverId ? attempt : undefined;
  };
  return {
    failure: () => refused() || mine()?.errorMessage || "",
    submitting: () => {
      const lifecycle = mine()?.lifecycle;
      return lifecycle === "active" || lifecycle === "sent";
    },
    async submit({ text: typed, attachments, cwd }: FirstPrompt): Promise<void> {
      refused.set("");
      const prompt = typed.trim();
      const wire = attachmentsToSend(attachments);
      const nothing = !prompt && !wire.images.length && !wire.attachments.length;
      const problem = !input.serverId
        ? text("composer.errors.noHostSelected")
        : nothing
          ? text("composer.errors.initialPromptRequired")
          : input.validate({ text: prompt, attachments, cwd });
      if (problem) {
        refused.set(problem);
        throw new Error(problem);
      }
      const attempt: PendingCreateAttempt = {
        draftId: input.draftId,
        serverId: input.serverId,
        workspaceId: input.workspaceId,
        agentId: null,
        clientMessageId: `${input.draftId}:initial-message`,
        text: prompt,
        timestamp: Date.now(),
        lifecycle: "active",
      };
      if (wire.images.length) attempt.images = wire.images;
      if (wire.attachments.length) attempt.attachments = wire.attachments;
      if (!begin(attempt)) throw new Error(text("composer.errors.alreadyLoading"));
      let agent: AgentReport;
      try {
        agent = await input.create(attempt, cwd);
      } catch (cause) {
        const error = toErrorMessage(cause);
        finish(attempt, { error });
        throw cause;
      }
      input.model?.handOffFirstPrompt(agent.id, firstPromptMessage(attempt));
      finish(attempt, { agentId: agent.id });
      input.created(agent);
    },
  };
}
