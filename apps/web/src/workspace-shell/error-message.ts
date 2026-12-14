import { text } from "../i18n/text";
export function messageOf(reason: unknown) {
  return reason instanceof Error ? reason.message : text("requests.unknownError");
}
