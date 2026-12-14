/** What a toast says about its message, which picks its mark. */
export type ToastTone = "default" | "info" | "success" | "warning" | "error";

export interface ToastOptions {
  tone?: ToastTone;
  /** How long a non-error message stays, in ms; `null` keeps it until dismissed or replaced. */
  visibleMs?: number | null;
  testID?: string;
  /** Runs once when the toast goes. */
  onDismiss?: () => void;
}

/** The toast on screen. */
export interface ShownToast extends ToastOptions {
  id: number;
  message: string;
  tone: ToastTone;
  visibleMs: number | null;
  /** Replaces the tone's mark: a check in the text's color, or a spinner for work under way. */
  mark?: "copied" | "busy";
}

/** How the Pane shows a toast. Errors stack above the latest other message. */
export interface Toaster {
  /** Shows `message`; the returned function takes it away unless another replaced it. */
  show(message: string, options?: ToastOptions): () => void;
  /** Says something was copied, naming it when given. */
  copied(label?: string): void;
  /** Shows a failure that stays until dismissed or the error stack is full. */
  error(cause: unknown): void;
}
