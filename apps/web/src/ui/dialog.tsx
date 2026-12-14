/**
 * Modal dialogs: a centered card over a dimmed backdrop that holds focus until it closes. `Dialog`
 * closes on Escape, Back, a press on the backdrop and its close button; `AlertDialog` asks for a
 * decision and closes only through its own actions, Escape and Back.
 */
import { type Child, createContext, Portal, readContext, Show } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Button, type ButtonProps } from "./button";
import { XIcon } from "./icons";
import {
  attachPart,
  attachPopup,
  createPopup,
  currentPopup,
  type FocusOptions,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  type TriggerProps,
  triggerProps,
} from "./popup";

type RootProps = PopupRootProps & { children: Child | ((popup: Popup) => Child) };

/** Whether a dialog sits inside another dialog. */
const InsideDialog = createContext(false, "inside-dialog");
/** Dialogs opened from inside another, which leave the backdrop to the outermost one. */
const nestedDialogs = new WeakSet<Popup>();

function root(props: RootProps, alert: boolean): Child {
  const popup = createPopup(props, { modal: true, outsidePress: !alert });
  if (readContext(InsideDialog)) nestedDialogs.add(popup);
  const children = props.children;
  return (
    <InsideDialog.Provider value={true}>
      <PopupProvider popup={popup}>
        {typeof children === "function" && children.length > 0
          ? (children as (popup: Popup) => Child)(popup)
          : (children as Child)}
      </PopupProvider>
    </InsideDialog.Provider>
  );
}

export function Dialog(props: RootProps): Child {
  return root(props, false);
}

export function AlertDialog(props: RootProps): Child {
  return root(props, true);
}

/** Makes its child the dialog's trigger: `{(trigger) => <Button {...trigger}>…</Button>}`. */
export function DialogTrigger(props: { children: (trigger: TriggerProps) => Child }): Child {
  return props.children(triggerProps(currentPopup("DialogTrigger")));
}
export const AlertDialogTrigger = DialogTrigger;

const backdropClass =
  "fixed inset-0 isolate z-50 bg-black/30 backdrop-blur-[2px] duration-fast ease-standard data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-instant";

/** Attributes a dialog's element takes besides its own, such as a test id or a style. */
type ElementProps = Omit<JSX.IntrinsicElements["div"], "class" | "children" | "role">;

interface ModalProps extends FocusOptions {
  popup: Popup;
  slot: string;
  role: "dialog" | "alertdialog";
  class: string;
  attributes?: ElementProps;
  children: Child;
}

function Modal(props: ModalProps): Child {
  const { popup } = props;
  return (
    <Show when={popup.presence.mounted}>
      <Portal>
        {nestedDialogs.has(popup) ? null : (
          <div
            data-slot={`${props.slot === "dialog-content" ? "dialog" : "alert-dialog"}-overlay`}
            class={backdropClass}
            ref={(element) => attachPart(popup, element, { inside: false })}
          />
        )}
        {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is dialog or alertdialog */}
        <div
          {...(props.attributes ?? {})}
          role={props.role}
          aria-modal="true"
          aria-labelledby={() => popup.titleId()}
          aria-describedby={() => popup.descriptionId()}
          data-slot={props.slot}
          class={props.class}
          ref={(element) => {
            attachPopup(popup, element, {
              // A dialog opened by touch takes focus itself, so no field brings up the keyboard.
              initialFocus:
                props.initialFocus ?? ((method) => (method === "touch" ? element : true)),
              finalFocus: props.finalFocus,
            });
            props.attributes?.ref?.(element as HTMLDivElement);
          }}
        >
          {props.children}
        </div>
      </Portal>
    </Show>
  );
}

function CloseX(props: { popup: Popup }): Child {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      // As tall as a touch header row, so it stays level with the title beside it.
      touch="grow"
      class="absolute top-4 right-4"
      data-slot="dialog-close"
      onClick={(event) => props.popup.setOpen(false, "trigger", event)}
    >
      <XIcon />
      <span class="sr-only">{text("general.action.close")}</span>
    </Button>
  );
}

export function DialogContent(
  props: FocusOptions &
    ElementProps & { class?: string; showCloseButton?: boolean; children: Child },
): Child {
  const popup = currentPopup("DialogContent");
  const {
    class: _class,
    showCloseButton: _close,
    children: _children,
    initialFocus,
    finalFocus,
    ...attributes
  } = props;
  return (
    <Modal
      popup={popup}
      slot="dialog-content"
      role="dialog"
      attributes={attributes}
      initialFocus={initialFocus}
      finalFocus={finalFocus}
      class={cn(
        "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-var(--spacing-page-gutter))] overflow-y-auto -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl bg-popover p-6 text-ui text-popover-foreground shadow-layer-overlay duration-fast ease-emphasized outline-none max-[480px]:p-4 sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-97 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-97 data-closed:duration-instant data-closed:ease-standard",
        props.class,
      )}
    >
      {props.children}
      {props.showCloseButton !== false && <CloseX popup={popup} />}
    </Modal>
  );
}

export function AlertDialogContent(
  props: FocusOptions & { class?: string; size?: "default" | "sm"; children: Child },
): Child {
  const popup = currentPopup("AlertDialogContent");
  return (
    <Modal
      popup={popup}
      slot="alert-dialog-content"
      role="alertdialog"
      attributes={{ "data-size": props.size ?? "default" }}
      initialFocus={props.initialFocus}
      finalFocus={props.finalFocus}
      class={cn(
        "group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid w-full max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-var(--spacing-page-gutter))] overflow-y-auto -translate-x-1/2 -translate-y-1/2 gap-2 rounded-2xl bg-popover p-6 text-popover-foreground shadow-layer-overlay duration-fast ease-emphasized outline-none max-[480px]:p-4 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-97 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-97",
        props.class,
      )}
    >
      {props.children}
    </Modal>
  );
}

type Slotted = { class?: string; children?: Child };

export function DialogHeader(props: Slotted): Child {
  return (
    <div data-slot="dialog-header" class={cn("flex flex-col gap-2 pr-8", props.class)}>
      {props.children}
    </div>
  );
}

export function DialogFooter(props: Slotted & { showCloseButton?: boolean }): Child {
  const popup = currentPopup("DialogFooter");
  return (
    <div
      data-slot="dialog-footer"
      class={cn("mt-2 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", props.class)}
    >
      {props.children}
      {props.showCloseButton && (
        <Button variant="outline" onClick={(event) => popup.setOpen(false, "trigger", event)}>
          {text("general.action.close")}
        </Button>
      )}
    </div>
  );
}

function Title(props: Slotted & { slot: string; base: string }): Child {
  const popup = currentPopup("Title");
  const id = `${popup.id}-title`;
  popup.titleId.set(id);
  return (
    <h2 id={id} data-slot={props.slot} class={cn(props.base, props.class)}>
      {props.children}
    </h2>
  );
}

function Description(props: Slotted & { slot: string; base: string }): Child {
  const popup = currentPopup("Description");
  const id = `${popup.id}-description`;
  popup.descriptionId.set(id);
  return (
    <p id={id} data-slot={props.slot} class={cn(props.base, props.class)}>
      {props.children}
    </p>
  );
}

export function DialogTitle(props: Slotted): Child {
  return (
    <Title
      {...props}
      slot="dialog-title"
      base="font-heading text-title font-semibold tracking-[-0.01em]"
    />
  );
}

export function DialogDescription(props: Slotted): Child {
  return (
    <Description
      {...props}
      slot="dialog-description"
      base="text-description text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground"
    />
  );
}

/** A button that closes the dialog it is in, then does what its `onClick` asks. */
export function DialogClose(props: ButtonProps): Child {
  const popup = currentPopup("DialogClose");
  const { onClick, ...rest } = props;
  return (
    <Button
      data-slot="dialog-close"
      {...rest}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) popup.setOpen(false, "trigger", event);
      }}
    />
  );
}

export function AlertDialogHeader(props: Slotted): Child {
  return (
    <div
      data-slot="alert-dialog-header"
      class={cn(
        "grid grid-rows-[auto_1fr] place-items-center gap-2 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

export function AlertDialogFooter(props: Slotted): Child {
  return (
    <div
      data-slot="alert-dialog-footer"
      class={cn(
        "mt-4 flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

export function AlertDialogMedia(props: Slotted): Child {
  return (
    <div
      data-slot="alert-dialog-media"
      class={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-xl bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-6",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

export function AlertDialogTitle(props: Slotted): Child {
  return (
    <Title
      {...props}
      slot="alert-dialog-title"
      base="font-heading text-title font-semibold tracking-[-0.01em] sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2"
    />
  );
}

export function AlertDialogDescription(props: Slotted): Child {
  return (
    <Description
      {...props}
      slot="alert-dialog-description"
      base="text-description text-balance text-muted-foreground md:text-pretty *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground"
    />
  );
}

/** The decision; closing is the caller's, after the action succeeds. */
export function AlertDialogAction(props: ButtonProps): Child {
  return <Button data-slot="alert-dialog-action" {...props} />;
}

export function AlertDialogCancel(props: ButtonProps): Child {
  const popup = currentPopup("AlertDialogCancel");
  const { onClick, variant = "outline", ...rest } = props;
  return (
    <Button
      data-slot="alert-dialog-cancel"
      variant={variant}
      {...rest}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) popup.setOpen(false, "trigger", event);
      }}
    />
  );
}
