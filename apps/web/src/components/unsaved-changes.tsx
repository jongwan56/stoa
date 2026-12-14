import { type Child, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";

/** Asks before leaving with unsaved changes, and waits while `blocked` holds. */
export function unsavedChanges(dirty: () => boolean, blocked: () => boolean = () => false) {
  const pending = signal<(() => void) | null>(null);
  return {
    requestLeave(action: () => void) {
      if (blocked()) return;
      if (dirty()) pending.set(action);
      else action();
    },
    confirmation: (
      <DiscardChangesDialog
        open={() => pending() !== null}
        onCancel={() => pending.set(null)}
        onDiscard={() => {
          if (blocked()) return;
          const action = pending.peek();
          pending.set(null);
          action?.();
        }}
      />
    ),
  };
}

function DiscardChangesDialog(props: {
  open: () => boolean;
  onCancel: () => void;
  onDiscard: () => void;
}): Child {
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) props.onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>{text("general.unsaved.title")}</AlertDialogTitle>
        <AlertDialogDescription>{text("general.unsaved.description")}</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>{text("general.unsaved.keepEditing")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => props.onDiscard()}>
            {text("general.unsaved.discard")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
