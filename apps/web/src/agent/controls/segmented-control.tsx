import { type Child, For, type MaybeAccessor, read, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { pressHandlers } from "./button";

/** One of the views a segmented control chooses among. */
export interface Segment<T extends string> {
  value: T;
  label: string;
  testID?: string;
}

/**
 * One view chosen among a few, as a row of Stoa's ghost Buttons (default size, or small for
 * `sm`). The chosen one is pressed (`aria-pressed`), filled as selected and in the text color; the
 * rest rest muted. Pressing the chosen one again does nothing.
 */
export function SegmentedControl<T extends string>(props: {
  segments: readonly Segment<T>[];
  value: MaybeAccessor<T>;
  onChange: (value: T) => void;
  size?: "sm" | "md";
  testID?: string;
}): Child {
  return (
    <div class="flex shrink-0 items-center gap-1" data-testid={props.testID}>
      <For each={props.segments} keyBy={(segment) => segment.value}>
        {(segment) => {
          const chosen = () => read(props.value) === segment().value;
          return (
            <Button
              {...pressHandlers({
                onPress: () => {
                  if (!untrack(chosen)) props.onChange(untrack(segment).value);
                },
              })}
              variant="ghost"
              size={props.size === "sm" ? "sm" : "default"}
              aria-pressed={() => (chosen() ? "true" : "false")}
              data-testid={untrack(segment).testID}
              class={() =>
                cn(
                  "text-muted-foreground",
                  chosen() &&
                    "bg-interactive-selected text-foreground hover:bg-interactive-selected",
                )
              }
            >
              {() => segment().label}
            </Button>
          );
        }}
      </For>
    </div>
  );
}
