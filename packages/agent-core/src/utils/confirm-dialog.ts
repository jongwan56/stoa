import { text } from "@stoa/agent-core/i18n/text";

/** A question the Pane asks before it does something: the labels default to confirm and cancel. */
export interface ConfirmDialogInput {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Whether what confirming does cannot be undone. */
  destructive?: boolean;
}

/** A question as the page draws it, with every label in words. */
export type ConfirmDialogRequest = Required<ConfirmDialogInput>;

/** Draws a question and answers whether it was confirmed. */
export type ConfirmDialogPresenter = (request: ConfirmDialogRequest) => Promise<boolean>;

const presenters: ConfirmDialogPresenter[] = [];

/** Lets the page ask the questions; the presenter registered last asks them until it is removed. */
export function registerConfirmDialogPresenter(presenter: ConfirmDialogPresenter): () => void {
  presenters.push(presenter);
  return () => {
    const at = presenters.lastIndexOf(presenter);
    if (at >= 0) presenters.splice(at, 1);
  };
}

/**
 * Asks the question in the Pane on screen and answers whether it was confirmed. What held focus lets
 * go of it first, so an on-screen keyboard leaves. Without a Pane to ask in, it fails.
 */
export function confirmDialog(input: ConfirmDialogInput): Promise<boolean> {
  const ask = presenters.at(-1);
  if (!ask)
    return Promise.reject(new Error("[ConfirmDialog] No web confirmation backend is available."));
  const focused = globalThis.document?.activeElement as HTMLElement | null | undefined;
  focused?.blur?.();
  return ask({
    title: input.title,
    message: input.message,
    confirmLabel: input.confirmLabel ?? text("common.actions.confirm"),
    cancelLabel: input.cancelLabel ?? text("common.actions.cancel"),
    destructive: input.destructive ?? false,
  });
}
