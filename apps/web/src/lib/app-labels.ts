import { text } from "@/i18n/text";
export const HTML_PREVIEW_TITLE = text("panes.htmlPreview");

export const ENROLLMENT_LABELS = {
  register: text("shell.register.register"),
  personName: text("shell.register.personName"),
  pendingHost: text("shell.register.pendingHost"),
  continue: text("shell.register.continue"),
} as const;

export function hostAgentEnabledLabel(name: string): string {
  return text("panes.hostAgentEnabled", { name });
}
