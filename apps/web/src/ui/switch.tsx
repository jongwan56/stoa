/** An on/off setting that applies as soon as it changes. */
import { type Child, type MaybeAccessor, read, signal, untrack } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { nativeHaptic } from "@/native-bridge";

export type SwitchProps = Omit<
  JSX.IntrinsicElements["button"],
  "class" | "onClick" | "disabled" | "children"
> & {
  /** Controls the state; without it the switch keeps its own, starting at `defaultChecked`. */
  checked?: MaybeAccessor<boolean>;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean, event: Event) => void;
  disabled?: MaybeAccessor<boolean | undefined>;
  class?: MaybeAccessor<string | undefined>;
};

export function Switch(props: SwitchProps): Child {
  const {
    checked,
    defaultChecked = false,
    onCheckedChange,
    disabled,
    class: className,
    ...rest
  } = props;
  const local = signal(defaultChecked);
  const isChecked = () => (checked === undefined ? local() : read(checked));
  const isDisabled = () => Boolean(read(disabled));
  const state = {
    "data-checked": () => (isChecked() ? "" : undefined),
    "data-unchecked": () => (isChecked() ? undefined : ""),
    "data-disabled": () => (isDisabled() ? "" : undefined),
  };
  return (
    <button
      type="button"
      role="switch"
      data-slot="switch"
      {...rest}
      {...state}
      aria-checked={() => (isChecked() ? "true" : "false")}
      aria-disabled={() => (isDisabled() ? "true" : undefined)}
      tabIndex={() => (isDisabled() ? -1 : 0)}
      onClick={(event) => {
        if (untrack(isDisabled)) return;
        const next = !untrack(isChecked);
        // A switch that flips gives the platform's toggle feedback on Android.
        nativeHaptic("toggle");
        onCheckedChange?.(next, event);
        if (checked === undefined) local.set(next);
      }}
      class={() =>
        cn(
          "peer relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent bg-switch-track transition-colors duration-standard ease-standard outline-none focus-visible:shadow-focus-ring data-checked:bg-primary data-disabled:opacity-[var(--disabled-opacity)]",
          read(className),
        )
      }
    >
      <span
        data-slot="switch-thumb"
        {...state}
        class="pointer-events-none block size-4 rounded-full bg-switch-thumb shadow-layer-tab transition-transform duration-standard ease-standard data-checked:translate-x-4"
      />
    </button>
  );
}
