import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button as StoaButton } from "@/ui/button";

/** The looks a Pane button takes, each Stoa's Button variant of that name. */
export type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";
/** `md` is Stoa's default Button (32px), `sm` its small one (28px). */
export type ButtonSize = "sm" | "md";

type Listener = (event?: unknown) => void;

/** How a Pane control is pressed and pointed at. */
export interface PressProps {
  onPress?: Listener;
  /** A mouse or pen pointer came over the control; a finger never does. */
  onHoverIn?: Listener;
  /** A mouse or pen pointer left it. */
  onHoverOut?: Listener;
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
}

/** Attributes a tooltip, a menu or a test adds to a control's element. */
export type ElementAttributes = {
  [name: `aria-${string}` | `data-${string}`]: MaybeAccessor<string | number | boolean | undefined>;
};

/**
 * The listeners that press a Pane control: a click runs `onPress` and ends there, as does the Enter
 * or Space that clicked it, so the row or Pane around the control never takes it as its own press.
 * A click with Alt held is left alone. Hover is reported for mouse and pen pointers only.
 */
export function pressHandlers(press: PressProps) {
  return {
    onClick(event: MouseEvent) {
      event.stopPropagation();
      if (!event.altKey) press.onPress?.(event);
    },
    onKeyDown(event: KeyboardEvent) {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    },
    onPointerEnter(event: PointerEvent) {
      press.onPointerEnter?.(event);
      if (event.pointerType !== "touch") press.onHoverIn?.(event);
    },
    onPointerLeave(event: PointerEvent) {
      press.onPointerLeave?.(event);
      if (event.pointerType !== "touch") press.onHoverOut?.(event);
    },
  };
}

/** The glyph Stoa's Button holds at each size. */
const GLYPH = { md: 16, sm: 14 } as const;

/** Stoa's Button size for a label (with or without an icon) and for an icon alone. */
const SIZES = {
  md: { label: "default", icon: "icon" },
  sm: { label: "sm", icon: "icon-sm" },
} as const;

export type ButtonProps = PressProps &
  ElementAttributes & {
    children?: Child;
    variant?: MaybeAccessor<ButtonVariant>;
    size?: ButtonSize;
    /** The icon before the label, drawn at the size it is given in the label's color. */
    leftIcon?: (size: number) => Child;
    /** `1` keeps the label on one line, ending in an ellipsis when the button is too narrow. */
    numberOfLines?: 1;
    disabled?: MaybeAccessor<boolean | undefined>;
    accessibilityLabel?: MaybeAccessor<string | undefined>;
    testID?: string;
    ref?: (element: HTMLButtonElement) => void;
  };

/**
 * A button in the Agent Pane: Stoa's Button of the variant asked (secondary unless said), 32px or
 * 28px tall, or that square when an icon stands alone. A ghost button's label rests muted until
 * pointed at. It is pressed as {@link pressHandlers} says.
 */
export function Button(props: ButtonProps): Child {
  const {
    children,
    variant = "secondary",
    size = "md",
    leftIcon,
    numberOfLines,
    disabled,
    accessibilityLabel,
    testID,
    onPress,
    onHoverIn,
    onHoverOut,
    onPointerEnter,
    onPointerLeave,
    ...attributes
  } = props;
  const alone = children == null && leftIcon != null;
  const icon = leftIcon?.(GLYPH[size]);
  return (
    <StoaButton
      {...attributes}
      {...pressHandlers({ onPress, onHoverIn, onHoverOut, onPointerEnter, onPointerLeave })}
      variant={variant}
      size={SIZES[size][alone ? "icon" : "label"]}
      disabled={() => Boolean(read(disabled))}
      aria-label={() => read(accessibilityLabel)}
      data-testid={testID}
      class={() =>
        cn(
          read(variant) === "ghost" && "text-muted-foreground",
          numberOfLines === 1 && "max-w-full min-w-0",
        )
      }
    >
      {icon == null || alone ? (
        icon
      ) : (
        <span data-icon="inline-start" class="inline-flex">
          {icon}
        </span>
      )}
      {children == null ? null : numberOfLines === 1 ? (
        <span class="min-w-0 truncate">{children}</span>
      ) : (
        children
      )}
    </StoaButton>
  );
}
