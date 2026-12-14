import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import {
  type ButtonSize,
  type ButtonTouch,
  buttonVariants,
  defaultButtonTouch,
} from "./button-variants";

export type Variant = "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";
export type Size = ButtonSize;
export type Touch = ButtonTouch;

export type ButtonProps = Omit<JSX.IntrinsicElements["button"], "class" | "title"> & {
  variant?: MaybeAccessor<Variant>;
  size?: MaybeAccessor<Size>;
  /** What the button does on touch screens; by default its size decides (`defaultButtonTouch`). */
  touch?: MaybeAccessor<Touch>;
  class?: MaybeAccessor<string | undefined>;
  children?: Child;
};

/** Stoa's button: a native button with the variant's fill and the size's box. */
export function Button(props: ButtonProps): Child {
  const { variant = "default", size = "default", touch, class: className, type, ...rest } = props;
  return (
    <button
      type={type ?? "button"}
      data-slot="button"
      data-variant={() => read(variant)}
      data-size={() => read(size)}
      {...rest}
      class={() =>
        cn(
          buttonVariants({
            variant: read(variant),
            size: read(size),
            touch: read(touch) ?? defaultButtonTouch(read(size)),
          }),
          read(className),
        )
      }
    />
  );
}
