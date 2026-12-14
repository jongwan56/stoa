import { type Accessor, type Child, type MaybeAccessor, read } from "@stoa/view";
import { Button as StoaButton } from "@/ui/button";
import type { Icon } from "@/ui/icon";
import { uniqueId } from "@/ui/popup";
import { pressHandlers } from "../controls/button";
import { LoadingSpinner } from "../display/loading-spinner";

/**
 * A button that answers a prompt: Stoa's Button of `variant` (32px) with a 16px icon before its
 * label, named by the label. A long label wraps, and a description says under it what the choice
 * does. While its answer is on the way it shows only a spinner, keeping its place and focus.
 */
export function ReplyButton(props: {
  variant: "default" | "secondary" | "outline";
  icon: Icon;
  label: MaybeAccessor<string>;
  description?: string;
  busy: Accessor<boolean>;
  disabled: Accessor<boolean>;
  testID: string;
  onPress(): void;
}): Child {
  const { variant, icon: Glyph, description } = props;
  const descriptionId = description ? uniqueId("prompt-action-description") : undefined;
  return (
    <StoaButton
      {...pressHandlers({ onPress: () => props.onPress() })}
      variant={variant}
      size="default"
      disabled={props.disabled}
      aria-label={() => read(props.label)}
      data-testid={props.testID}
      aria-describedby={descriptionId}
      class="relative h-auto min-h-8 touch:min-h-(--size-touch-target) max-w-full py-1 text-left whitespace-normal [overflow-wrap:anywhere]"
    >
      <span
        class="flex min-w-0 items-start gap-2"
        style={() => ({ opacity: props.busy() ? "0" : undefined })}
      >
        <span data-icon="inline-start" class="inline-flex h-[1lh] shrink-0 items-center">
          <Glyph size={16} color="currentColor" />
        </span>
        <span class="flex min-w-0 flex-col">
          <span>{() => read(props.label)}</span>
          {description ? (
            <span
              id={descriptionId}
              class={variant === "default" ? "font-normal" : "font-normal text-muted-foreground"}
            >
              {description}
            </span>
          ) : null}
        </span>
      </span>
      {() =>
        props.busy() ? (
          <span class="absolute inset-0 grid place-items-center">
            <LoadingSpinner size="small" color="currentColor" />
          </span>
        ) : null
      }
    </StoaButton>
  );
}
