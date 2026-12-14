import { z } from "zod";
import { text } from "./pane-fields.js";

/** An object that names what it is in `type`, as every Pane message and most of its parts do. */
export function tagged<Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape) {
  return z.object({ type: z.literal(type), ...shape });
}

/** A message the Host sends a Pane: what it answers or reports in `type`, its fields in `payload`. */
export function paneReply<Type extends string, Payload extends z.ZodRawShape>(
  type: Type,
  payload: Payload,
) {
  return z.object({ type: z.literal(type), payload: z.object(payload) });
}

const textValues = z.record(text, z.union([text, z.number()]));

/**
 * The catalog entry (`kind`) and values a Host gives for a text it also sends in English. The
 * English text is what shows when this is missing, so a form this Pane cannot read, from a newer
 * Host or a broken one, is dropped instead of failing the whole message.
 */
export const AgentTextSchema = z
  .object({ kind: text, params: textValues.optional() })
  .optional()
  .catch(undefined);
