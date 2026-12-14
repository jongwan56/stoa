import { text } from "./i18n/text";

export function toErrorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return text("common.errors.unknown");
}
