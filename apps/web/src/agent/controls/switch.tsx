import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { rowHeight } from "@stoa/agent-core/controls-layout";
import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { Switch } from "@/ui/switch";

/**
 * A setting turned on or off in the Agent Pane: Stoa's Switch, named by `label`. It stands as
 * tall as a row's controls there (32px, 44px for touch), so it lines up with rows that hold a
 * button, and on touch screens it takes presses across the touch target. Flipping it stays with it
 * and never presses the row around it.
 */
export function SettingSwitch(props: {
  value: MaybeAccessor<boolean>;
  onChange?: (on: boolean) => void;
  disabled?: MaybeAccessor<boolean | undefined>;
  label?: string;
  testID?: string;
}): Child {
  return (
    // The press ends here, after the switch has taken it.
    // biome-ignore lint/a11y/noStaticElementInteractions: only stops the switch's own click
    // biome-ignore lint/a11y/useKeyWithClickEvents: the switch's keys reach it as its click
    <div
      class="flex shrink-0 items-center"
      style={() => ({ "min-height": `${rowHeight("md", isNarrowWindow())}px` })}
      onClick={(event) => event.stopPropagation()}
    >
      <Switch
        class="touch-hit"
        checked={() => read(props.value)}
        disabled={() => read(props.disabled) ?? false}
        aria-label={props.label}
        data-testid={props.testID}
        onCheckedChange={(on) => props.onChange?.(on)}
      />
    </div>
  );
}
