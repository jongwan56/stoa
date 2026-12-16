import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";

export type TextareaProps = Omit<JSX.IntrinsicElements["textarea"], "class"> & {
  class?: MaybeAccessor<string | undefined>;
  /** The browser's own writing suggestions, where it has them. */
  writingSuggestions?: boolean;
};

export function Textarea(props: TextareaProps): Child {
  const { class: className, writingSuggestions, ...rest } = props;
  return (
    <textarea
      data-slot="textarea"
      writingsuggestions={writingSuggestions === undefined ? undefined : String(writingSuggestions)}
      {...rest}
      class={() =>
        cn(
          "w-full min-w-0 resize-none rounded-md border border-transparent bg-field px-3 py-2 text-control transition-[background-color,border-color,box-shadow] duration-standard ease-standard outline-none placeholder:text-control placeholder:text-muted-foreground hover:bg-field-hover focus-visible:border-focus focus-visible:bg-surface focus-visible:shadow-focus-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-[var(--disabled-opacity)] aria-invalid:border-destructive aria-invalid:shadow-danger-ring touch:text-draft",
          read(className),
        )
      }
    />
  );
}
