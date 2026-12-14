import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent } from "@/ui/dialog";
import { paneOverlay } from "./pane-overlay";

/**
 * A viewer over the whole screen, such as an image or a diagram shown larger: Stoa's Dialog
 * filling the screen inside its safe areas and below the Windows caption. The viewer's own
 * toolbar carries its close button. Escape and Back also close the Pane's overlay.
 */
export function ViewerDialog(props: {
  open: MaybeAccessor<boolean>;
  onClose: () => void;
  /** What takes focus as it opens: the viewer itself unless this names something. */
  initialFocus?: () => HTMLElement | null | undefined;
  class?: string;
  /** The viewer's element, as it is drawn. */
  ref?: (element: HTMLElement) => void;
  children?: Child;
}): Child {
  let viewer: HTMLElement | undefined;
  paneOverlay(() => read(props.open));
  return (
    <Dialog open={() => read(props.open)} onOpenChange={(next) => next || props.onClose()}>
      <DialogContent
        ref={(element) => {
          viewer = element;
          props.ref?.(element);
        }}
        // A dialog otherwise keeps clear of the screen's edges and scrolls.
        style={{ "max-height": "none", overflow: "hidden" }}
        showCloseButton={false}
        initialFocus={() => props.initialFocus?.() ?? viewer}
        class={cn(
          "agent-viewer-dialog inset-0 flex h-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none shadow-none sm:max-w-none",
          props.class,
        )}
      >
        {props.children}
      </DialogContent>
    </Dialog>
  );
}
