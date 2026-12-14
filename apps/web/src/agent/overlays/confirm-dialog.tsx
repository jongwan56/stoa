import {
  type ConfirmDialogRequest,
  registerConfirmDialogPresenter,
} from "@stoa/agent-core/utils/confirm-dialog";
import { type Child, effect, onCleanup, signal } from "@stoa/view";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/dialog";
import { surfaceActive } from "@/ui/surface";

/**
 * Asks the Pane's questions (`confirmDialog`) in Stoa's alert dialog: the title and message over
 * the cancel and confirm actions, the confirm one filled with danger when what it does cannot be
 * undone. Cancel, Escape and Back answer no. Focus then goes back to what last held it before the
 * question, as long as that is still on the page. Only a Pane on screen asks: one that leaves the
 * screen stops taking questions and answers no to the one it shows, and so does a newer question.
 */
export function ConfirmDialogHost(): Child {
  const active = surfaceActive();
  /** The question being asked and how to answer it. */
  let asking: ((yes: boolean) => void) | null = null;
  /** What held focus lately, latest last, which focus goes back to after a question. */
  const held: Element[] = [];
  const remember = (event: FocusEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest('[role="alertdialog"]')) return;
    held.push(target);
    if (held.length > 10) held.shift();
  };
  const giveBack = () => {
    for (let i = held.length - 1; i >= 0; i--) {
      const element = held[i];
      if (element instanceof HTMLElement && element.isConnected) return element;
    }
    return true;
  };
  const open = signal(false);
  // Kept as the dialog closes, so it leaves with its words.
  const question = signal<ConfirmDialogRequest | null>(null);

  const answer = (yes: boolean) => {
    const reply = asking;
    asking = null;
    open.set(false);
    reply?.(yes);
  };

  effect(() => {
    if (!active()) return;
    document.addEventListener("focusin", remember, true);
    onCleanup(() => document.removeEventListener("focusin", remember, true));
    onCleanup(
      registerConfirmDialogPresenter(
        (request) =>
          new Promise<boolean>((resolve) => {
            asking?.(false);
            asking = resolve;
            question.set(request);
            open.set(true);
          }),
      ),
    );
    onCleanup(() => answer(false));
  });

  const words = (pick: (request: ConfirmDialogRequest) => string) => () => {
    const request = question();
    return request ? pick(request) : "";
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => next || answer(false)}>
      <AlertDialogContent finalFocus={giveBack}>
        <AlertDialogHeader>
          <AlertDialogTitle>{words((request) => request.title)}</AlertDialogTitle>
          <AlertDialogDescription>{words((request) => request.message)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{words((request) => request.cancelLabel)}</AlertDialogCancel>
          <AlertDialogAction
            variant={() => (question()?.destructive ? "destructive" : "default")}
            onClick={() => answer(true)}
          >
            {words((request) => request.confirmLabel)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
