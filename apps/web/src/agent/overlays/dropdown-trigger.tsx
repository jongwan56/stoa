import type { Child, MaybeAccessor } from "@stoa/view";
import { Button } from "@/ui/button";
import { ChevronDown } from "@/ui/icons";
import { DropdownMenuTrigger } from "@/ui/menu";

/**
 * A select-style trigger for the menu around it: the chosen option's label and a chevron, in
 * Stoa's outline Button at the size of the controls beside it (`md` is Stoa's default Button,
 * `sm` its small one). Pressing it, or ArrowDown on it, opens the menu.
 */
export function DropdownTrigger(props: {
  /** The chosen option's label. */
  children: MaybeAccessor<string>;
  /** Icon or swatch before the label. */
  leading?: Child;
  size?: "sm" | "md";
  disabled?: MaybeAccessor<boolean | undefined>;
  accessibilityLabel?: MaybeAccessor<string | undefined>;
  testID?: string;
}): Child {
  return (
    <DropdownMenuTrigger>
      {(trigger) => (
        <Button
          {...trigger}
          variant="outline"
          size={props.size === "sm" ? "sm" : "default"}
          disabled={props.disabled}
          aria-label={props.accessibilityLabel}
          data-testid={props.testID}
        >
          {props.leading}
          <span class="min-w-0 truncate">{props.children}</span>
          <ChevronDown class="text-muted-foreground" />
        </Button>
      )}
    </DropdownMenuTrigger>
  );
}
