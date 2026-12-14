import { cva, type VariantProps } from "class-variance-authority";

// Desktop buttons are compact 8px rounded rectangles and touch screens get pills
// (`rounded-control`, styles.css). Fills carry every variant: no variant draws a dark stroke.
// A size draws its box through `--button-size`, so a class that sets the box outright replaces it
// on every screen, touch screens included.
export const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-control text-control font-medium text-inherit whitespace-nowrap transition-[background-color,border-color,color,box-shadow] duration-standard ease-standard hover:duration-0 active:duration-0 outline-none select-none focus-visible:shadow-focus-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-[var(--disabled-opacity)] aria-invalid:shadow-danger-ring [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-layer-button hover:bg-[var(--primary-hover)] active:bg-[var(--primary-pressed)]",
        outline:
          "bg-surface text-foreground shadow-layer-control hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] aria-expanded:bg-[var(--surface-pressed)]",
        secondary:
          "bg-field text-foreground hover:bg-field-hover active:bg-interactive-pressed aria-expanded:bg-interactive-selected",
        ghost:
          "hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed aria-expanded:bg-interactive-selected aria-expanded:text-foreground",
        destructive:
          "bg-destructive text-background shadow-layer-button hover:bg-[var(--danger-hover)] active:bg-[var(--danger-pressed)] dark:bg-destructive dark:text-background",
        link: "text-link underline-offset-4 hover:underline active:text-foreground",
      },
      size: {
        default:
          "h-(--button-size) [--button-size:--spacing(8)] gap-2 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-(--button-size) [--button-size:--spacing(6)] gap-1 px-2 text-caption has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--button-size) [--button-size:--spacing(7)] gap-1 px-3 text-meta has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-(--button-size) [--button-size:--spacing(10)] gap-2 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
        icon: "size-(--button-size) [--button-size:--spacing(8)]",
        "icon-xs":
          "size-(--button-size) [--button-size:--spacing(6)] rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-(--button-size) [--button-size:--spacing(7)]",
        "icon-lg": "size-(--button-size) [--button-size:--spacing(9)]",
      },
      /**
       * What the button does on compact and touch screens: `grow` draws it at the touch target,
       * `reach` keeps its drawn size and takes presses across the touch target around it.
       */
      touch: {
        grow: "touch:[--button-size:var(--size-touch-target)]",
        reach: "touch-hit",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;
export type ButtonSize = NonNullable<ButtonVariants["size"]>;
export type ButtonTouch = NonNullable<ButtonVariants["touch"]>;

/** Sizes that stand on their own grow to the touch target; the dense ones keep their size. */
export function defaultButtonTouch(size: ButtonSize): ButtonTouch {
  return size === "xs" || size === "sm" || size === "icon-xs" || size === "icon-sm"
    ? "reach"
    : "grow";
}
