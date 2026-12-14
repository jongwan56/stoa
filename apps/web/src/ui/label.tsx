import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";

export type LabelProps = Omit<JSX.IntrinsicElements["label"], "class"> & {
  class?: MaybeAccessor<string | undefined>;
};

export function Label(props: LabelProps): Child {
  const { class: className, ...rest } = props;
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: callers name the control with `for` or nest it
    <label
      data-slot="label"
      {...rest}
      class={() =>
        cn(
          "flex items-center gap-2 text-control font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:opacity-50",
          read(className),
        )
      }
    />
  );
}
