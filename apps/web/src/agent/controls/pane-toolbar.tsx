import { isNarrowWindow, PANE_TOOLBAR_HEIGHT } from "@stoa/agent-core/constants/layout";
import type { KeyName } from "@stoa/agent-core/shortcut-labels";
import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Shortcut } from "../display/shortcut";
import { PANE_EDGE_INSET } from "../display/tree-primitives";
import { Tooltip } from "../overlays/tooltip";
import { ICON_BUTTON_GLYPH_SIZE, IconButton, iconButtonFrameSize } from "./icon-button";

/** The height of a Pane's content toolbar: the touch target on compact screens. */
export function toolbarHeight(compact: boolean): number {
  return PANE_TOOLBAR_HEIGHT[compact ? "xs" : "md"];
}

/**
 * The bar over a work Pane's content (a file's toolbar, the explorer's header), as tall as the
 * Pane's secondary header, on the surface over a hairline.
 */
export function PaneContentToolbar(props: {
  children: Child;
  class?: string;
  style?: Record<string, string>;
  testID?: string;
}): Child {
  return (
    <div
      class={cn("flex shrink-0 flex-col border-b border-border bg-surface", props.class)}
      style={() => ({ height: `${toolbarHeight(isNarrowWindow())}px`, ...props.style })}
      data-testid={props.testID}
    >
      {props.children}
    </div>
  );
}

/** Toolbar actions side by side, with no gap between them. */
export function ToolbarControls(props: { children: Child }): Child {
  return <div class="flex flex-row items-center">{props.children}</div>;
}

/**
 * An icon action of a toolbar or tab track, with a tooltip below it saying what it does (and its
 * keys), which opens after 300ms of pointing on the desktop layout and never on compact screens.
 */
export function ToolbarButton(props: {
  children: Child;
  label: MaybeAccessor<string>;
  /** What the tooltip says instead of the label, e.g. a status. */
  tooltip?: Child;
  selected?: MaybeAccessor<boolean>;
  shortcut?: KeyName[][] | null;
  tooltipSide?: "left" | "right" | "top" | "bottom";
  disabled?: MaybeAccessor<boolean | undefined>;
  testID?: string;
  "aria-expanded"?: MaybeAccessor<boolean>;
  "aria-pressed"?: MaybeAccessor<boolean>;
  onPress: () => void;
}): Child {
  const disabled = () => Boolean(read(props.disabled));
  return (
    <Tooltip
      content={[
        props.tooltip ?? (() => read(props.label)),
        props.shortcut ? <Shortcut chord={props.shortcut} /> : null,
      ]}
      side={props.tooltipSide ?? "bottom"}
      align="center"
      offset={8}
      delay={300}
      enabledOnDesktop
      enabledOnMobile={false}
      disabled={disabled}
    >
      {(trigger) => (
        <IconButton
          ref={trigger.ref}
          label={props.label}
          selected={props.selected}
          disabled={disabled}
          testID={props.testID}
          aria-expanded={props["aria-expanded"]}
          aria-pressed={props["aria-pressed"]}
          onPress={() => props.onPress()}
        >
          {props.children}
        </IconButton>
      )}
    </Tooltip>
  );
}

/** What a toolbar row ends with: a bare glyph in a wider hit box, or a control with its own frame. */
export type ToolbarEnd = "glyph" | "framed";

/**
 * The end padding that puts a toolbar row's last control on the line tree rows end their glyphs
 * at. A framed control is drawn to its own edge, so it pads by the whole inset; a bare glyph's hit
 * box reaches past its ink, so the row pads by less and lets the hit box overhang.
 */
export function toolbarEndPadding(compact: boolean, end: ToolbarEnd): number {
  if (end === "framed") return PANE_EDGE_INSET;
  return PANE_EDGE_INSET - (iconButtonFrameSize(compact) - ICON_BUTTON_GLYPH_SIZE) / 2;
}
