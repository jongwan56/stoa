import type { Child, MaybeAccessor } from "@stoa/view";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";

export function AppDialog(props: {
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  class?: string;
  children: Child;
}): Child {
  return (
    <Dialog open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <DialogContent class={props.class}>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          {props.description ? <DialogDescription>{props.description}</DialogDescription> : null}
        </DialogHeader>
        {props.children}
      </DialogContent>
    </Dialog>
  );
}
