/**
 * The prompts a Pane has sent and not yet seen through. A prompt is tracked from the moment the
 * Composer sends it until both the Host has accepted the request and the agent's own record shows
 * the prompt; until the record shows it, the conversation counts as busy.
 */

export interface PendingMessageSubmission {
  clientMessageId: string;
}

/**
 * Where a sent prompt is: `sending` until either side answers, `rpcAccepted` once the Host took
 * the request, `seen` once the agent's record showed it first. When the other side follows, the
 * prompt is done and leaves the list.
 */
export interface SentPrompt extends PendingMessageSubmission {
  phase: "sending" | "rpcAccepted" | "seen";
}

/** What a refused send means: the prompt is taken back, it was in the record already, or the Pane
 * never sent it. */
export type MessageSubmissionRejectionOutcome = "rejected" | "accepted" | "unknown";

type Submissions = readonly SentPrompt[];

const noneWaiting: readonly PendingMessageSubmission[] = [];
const unrecorded = ({ phase }: SentPrompt) => phase !== "seen";
const named = (clientMessageId: string) => (row: SentPrompt) =>
  row.clientMessageId === clientMessageId;

/** The prompts the agent's record has not shown yet. */
export function unrecordedPrompts(
  submissions?: Submissions | null,
): readonly PendingMessageSubmission[] {
  return submissions?.length ? submissions.filter(unrecorded) : noneWaiting;
}

export function hasUnrecordedPrompt(submissions?: Submissions | null): boolean {
  return Boolean(submissions?.some(unrecorded));
}

export function promptSent(
  submissions: Submissions,
  { clientMessageId }: PendingMessageSubmission,
): SentPrompt[] {
  if (submissions.some(named(clientMessageId)))
    throw new Error(`Message submission already exists: ${clientMessageId}`);
  return [...submissions, { clientMessageId, phase: "sending" }];
}

/** The Host took the send request. The same list when nothing changed. */
export function promptAccepted<List extends Submissions>(
  submissions: List,
  clientMessageId: string,
): List | SentPrompt[] {
  const row = submissions.find(named(clientMessageId));
  if (!row || row.phase === "rpcAccepted") return submissions;
  if (row.phase === "seen") return submissions.filter((other) => other !== row);
  return submissions.map((other) =>
    other === row ? { clientMessageId, phase: "rpcAccepted" as const } : other,
  );
}

/** The agent's record showed these prompts. The same list when it showed none of them. */
export function promptsRecorded<List extends Submissions>(
  submissions: List,
  clientMessageIds: readonly string[],
): List | SentPrompt[] {
  const shown = new Set(clientMessageIds);
  if (!submissions.some((row) => unrecorded(row) && shown.has(row.clientMessageId)))
    return submissions;
  return submissions.flatMap((row): SentPrompt[] => {
    if (!unrecorded(row) || !shown.has(row.clientMessageId)) return [row];
    return row.phase === "sending" ? [{ clientMessageId: row.clientMessageId, phase: "seen" }] : [];
  });
}

/** The Host refused the send request: the prompt leaves the list either way. */
export function promptRefused<List extends Submissions>(
  submissions: List,
  clientMessageId: string,
): { submissions: List | SentPrompt[]; outcome: MessageSubmissionRejectionOutcome } {
  const row = submissions.find(named(clientMessageId));
  if (!row) return { submissions, outcome: "unknown" };
  return {
    submissions: submissions.filter((other) => other !== row),
    outcome: row.phase === "seen" ? "accepted" : "rejected",
  };
}
