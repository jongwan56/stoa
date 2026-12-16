import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";

export const inputClass =
  "h-8 w-full min-w-0 rounded-md border border-transparent bg-field px-3 py-1 text-control transition-[background-color,border-color,box-shadow] duration-standard ease-standard outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-control file:font-medium file:text-foreground placeholder:text-control placeholder:text-muted-foreground hover:bg-field-hover focus-visible:border-focus focus-visible:bg-surface focus-visible:shadow-focus-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-[var(--disabled-opacity)] aria-invalid:border-destructive aria-invalid:shadow-danger-ring touch:text-draft";

export type InputProps = Omit<JSX.IntrinsicElements["input"], "class"> & {
  class?: MaybeAccessor<string | undefined>;
};

export function Input(props: InputProps): Child {
  const { class: className, ...rest } = props;
  return <input data-slot="input" {...rest} class={() => cn(inputClass, read(className))} />;
}
