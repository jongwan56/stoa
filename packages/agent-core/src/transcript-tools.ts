/**
 * A call's row gathers every update the agent sends about it. Updates arrive out of order and
 * partly (a replay can repeat a call's start after its result), so a call that finished stays
 * finished, a failure stands, and an update that says less than the row knows keeps what it knew.
 */
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import {
  type AgentToolCallData,
  type AgentToolCallStatus,
  isAgentToolCallItem,
  type StreamItem,
  type TimelinePosition,
  type ToolCallItem,
} from "./transcript-types";

/** A call is known by its id within its turn, since an agent may reuse ids across turns. */
export function toolIdentity(callId: string, turnId?: string): string {
  if (!turnId) return callId;
  return `turn:${encodeURIComponent(turnId)}/${encodeURIComponent(callId)}`;
}

/** The identity of the call a row shows, or null for any other row. */
export function streamTimelineItemIdentity(row: StreamItem): string | null {
  return isAgentToolCallItem(row) ? toolIdentity(row.payload.data.callId, row.turnId) : null;
}

/** `base` with the fields of `update` over it, or `base` itself when they change nothing. */
function overlay<T extends object>(base: T, update: T): T {
  const differs = (Object.keys(update) as (keyof T)[]).some((key) => base[key] !== update[key]);
  return differs ? { ...base, ...update } : base;
}

const hasFields = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length > 0;

/** One side (input or output) of an untyped call after an update: a blank update keeps it. */
function untypedSide(known: unknown, update: unknown): unknown {
  if (update === null) return known;
  return hasFields(known) && !hasFields(update) ? known : update;
}

/** What a call's detail becomes after an update. A typed detail is not given up for an untyped one. */
function mergeDetail(known: ToolCallDetail, update: ToolCallDetail): ToolCallDetail {
  if (update.type !== "unknown")
    return known.type === update.type ? overlay(known, update) : update;
  if (known.type !== "unknown") return known;
  const input = untypedSide(known.input, update.input);
  const output = untypedSide(known.output, update.output);
  return input === known.input && output === known.output
    ? known
    : { type: "unknown", input, output };
}

function nextStatus(known: AgentToolCallStatus, update: AgentToolCallStatus): AgentToolCallStatus {
  if (known === "failed" || update === "failed") return "failed";
  return known === "running" ? update : known;
}

/** `row` after `update`, stamped with its time and, when known, its Host position. */
export function mergeCall(
  row: ToolCallItem,
  update: AgentToolCallData,
  timestamp: Date | null,
  position?: TimelinePosition,
): ToolCallItem {
  const known = row.payload.data;
  const status = nextStatus(known.status, update.status);
  const merged: AgentToolCallData = {
    ...known,
    ...update,
    status,
    error:
      status === "failed" ? (update.error ?? known.error ?? { message: "Tool call failed" }) : null,
    detail: mergeDetail(known.detail, update.detail),
    metadata:
      known.metadata && update.metadata
        ? overlay(known.metadata, update.metadata)
        : (update.metadata ?? known.metadata),
  };
  return {
    ...row,
    timestamp,
    ...(position ? { timelineCursor: position } : {}),
    payload: { source: "agent", data: merged },
  };
}

const CALL_FIELDS = [
  "provider",
  "callId",
  "name",
  "status",
  "error",
  "detail",
  "metadata",
  "agentMessage",
] as const satisfies readonly (keyof AgentToolCallData)[];

/** Whether `after` shows anything `before` did not; its time alone does not count. */
export function callChanged(before: ToolCallItem, after: ToolCallItem): boolean {
  if (after.timelineCursor !== before.timelineCursor) return true;
  const [a, b] = [before.payload.data, after.payload.data];
  return CALL_FIELDS.some((field) => a[field] !== b[field]);
}
