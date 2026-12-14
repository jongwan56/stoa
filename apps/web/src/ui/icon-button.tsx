import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { Button, type ButtonProps } from "./button";
import { Tooltip } from "./tooltip";

export type IconButtonProps = ButtonProps & {
  /** The button's accessible name. */
  label: MaybeAccessor<string>;
  /** Shows the label, or this text, as a tooltip. */
  tooltip?: boolean | MaybeAccessor<string>;
  /** Shows the accessible label followed by this shortcut in a tooltip. */
  shortcut?: string;
  /** A second tooltip line for an alternate click action. */
  tooltipDetail?: MaybeAccessor<string | undefined>;
};

/** A ghost icon-only button named by `label`, 32px unless `size` says otherwise. */
export function IconButton(props: IconButtonProps): Child {
  const { label, tooltip = false, shortcut, tooltipDetail, class: className, ref, ...rest } = props;
  const button = (extraRef?: (element: HTMLElement) => void) => (
    <Button
      variant="ghost"
      size="icon"
      aria-label={() => read(label)}
      {...rest}
      ref={(element: HTMLButtonElement) => {
        ref?.(element);
        extraRef?.(element);
      }}
      class={className}
    />
  );
  if (!tooltip && !shortcut && !tooltipDetail) return button();
  return (
    <Tooltip
      content={() => {
        const value = read(tooltip);
        const title = shortcut
          ? `${read(label)} (${shortcut})`
          : typeof value === "string"
            ? value
            : read(label);
        const detail = read(tooltipDetail);
        return detail ? (
          <span>
            {title}
            <br />
            {detail}
          </span>
        ) : (
          title
        );
      }}
    >
      {(trigger) => button(trigger.ref)}
    </Tooltip>
  );
}
