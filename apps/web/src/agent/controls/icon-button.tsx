import { controlFit } from "@stoa/agent-core/controls-layout";
import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { type ElementAttributes, type PressProps, pressHandlers } from "./button";

/** The square an icon action takes: 24px for a pointer, the 44px touch target on touch. */
const SQUARE = { touch: 44, pointer: 24 } as const;

/** The glyph an icon action holds. */
export const ICON_BUTTON_GLYPH_SIZE = 14;

/** The square an icon action takes in a layout, for rows that line up with it. */
export function iconButtonFrameSize(compact: boolean): number {
  return SQUARE[controlFit(compact)];
}

export type IconButtonProps = PressProps &
  ElementAttributes & {
    /** Names the action. */
    label: MaybeAccessor<string>;
    children: Child;
    /** `ghost` is see-through, `secondary` filled. */
    variant?: "ghost" | "secondary";
    /** A toggle that is on keeps Stoa's selected fill; it is drawn, not announced. */
    selected?: MaybeAccessor<boolean>;
    disabled?: MaybeAccessor<boolean | undefined>;
    /** Stays 24px on touch screens, taking presses across the touch target around it. */
    keepSizeOnTouch?: boolean;
    class?: MaybeAccessor<string | undefined>;
    testID?: string;
    ref?: (element: HTMLButtonElement) => void;
  };

/**
 * An action drawn as its icon alone, as in Pane toolbars: Stoa's 24px row action, grown to the
 * touch target on touch screens unless it sits in a line of text that keeps its height. Its glyph
 * rests muted and takes the text color when pointed at. It is pressed as {@link pressHandlers}
 * says.
 */
export function IconButton(props: IconButtonProps): Child {
  const {
    label,
    children,
    variant = "ghost",
    selected,
    disabled,
    keepSizeOnTouch = false,
    class: extra,
    testID,
    onPress,
    onHoverIn,
    onHoverOut,
    onPointerEnter,
    onPointerLeave,
    ...attributes
  } = props;
  return (
    <Button
      {...attributes}
      {...pressHandlers({ onPress, onHoverIn, onHoverOut, onPointerEnter, onPointerLeave })}
      variant={variant}
      size="icon-xs"
      // Stoa grows an icon button to the touch target only when the glyph is its own child.
      touch={keepSizeOnTouch ? "reach" : "grow"}
      disabled={() => Boolean(read(disabled))}
      aria-label={() => read(label)}
      data-testid={testID}
      class={() =>
        cn(
          "text-muted-foreground hover:text-foreground",
          read(selected) && "bg-interactive-selected hover:bg-interactive-selected",
          read(extra),
        )
      }
    >
      {children}
    </Button>
  );
}
