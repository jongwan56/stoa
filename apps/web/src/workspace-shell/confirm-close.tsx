import { type Accessor, type Child, onCleanup, signal } from "@stoa/view";
import { text } from "@/i18n/text";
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

import type { UnsavedCloseChoice } from "./close-preparation";
import type { UnwrittenFile } from "./work-pane-close-guard";

interface CloseQuestion {
  name: string;
  work: readonly string[];
  answer(confirmed: boolean): void;
}

interface UnsavedCloseQuestion {
  name: string;
  files: readonly UnwrittenFile[];
  answer(choice: UnsavedCloseChoice): void;
}

export function closeConfirmation() {
  const pending = signal<CloseQuestion | null>(null);
  function answer(confirmed: boolean) {
    const question = pending.peek();
    pending.set(null);
    question?.answer(confirmed);
  }
  onCleanup(() => answer(false));
  return {
    pending,
    answer,
    ask: (name: string, work: readonly string[]) =>
      new Promise<boolean>((settle) => {
        pending.peek()?.answer(false);
        pending.set({ name, work, answer: settle });
      }),
  };
}

export function unsavedCloseConfirmation() {
  const pending = signal<UnsavedCloseQuestion | null>(null);
  function answer(choice: UnsavedCloseChoice) {
    const question = pending.peek();
    pending.set(null);
    question?.answer(choice);
  }
  onCleanup(() => answer("cancel"));
  return {
    pending,
    answer,
    ask: (name: string, files: readonly UnwrittenFile[]) =>
      new Promise<UnsavedCloseChoice>((settle) => {
        pending.peek()?.answer("cancel");
        pending.set({ name, files, answer: settle });
      }),
  };
}

export function ConfirmClose(props: {
  pending: Accessor<CloseQuestion | null>;
  answer(confirmed: boolean): void;
}): Child {
  return (
    <AlertDialog
      open={() => props.pending() !== null}
      onOpenChange={(open) => {
        if (!open) props.answer(false);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {() => text("workspaces.close.confirmTitle", { name: props.pending()?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription class="max-h-48 overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere]">
            {() =>
              props.pending()
                ? text("workspaces.close.confirmDescription", {
                    work: props.pending()?.work.join("\n"),
                  })
                : ""
            }
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{text("general.action.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => props.answer(true)}>
            {text("general.action.close")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ConfirmUnsavedClose(props: {
  pending: Accessor<UnsavedCloseQuestion | null>;
  answer(choice: UnsavedCloseChoice): void;
}): Child {
  return (
    <AlertDialog
      open={() => props.pending() !== null}
      onOpenChange={(open) => {
        if (!open) props.answer("cancel");
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {() => text("workspaces.close.unsavedTitle", { name: props.pending()?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription class="max-h-48 overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere]">
            {() =>
              props.pending()
                ? text("workspaces.close.unsavedDescription", {
                    files: props
                      .pending()
                      ?.files.map(({ path }) => path)
                      .join("\n"),
                  })
                : ""
            }
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{text("general.action.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => props.answer("discard")}>
            {text("workspaces.close.discardAndClose")}
          </AlertDialogAction>
          <AlertDialogAction variant="default" onClick={() => props.answer("save")}>
            {text("workspaces.close.saveAndClose")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
