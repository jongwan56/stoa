import type { Child } from "@stoa/view";

/**
 * Rows opened under the row that folded them stand indented behind a vertical hairline. The line
 * sits under the opened chevron's left edge; the rows start 21px in, where tool rows keep their
 * place, a gap clear of the line.
 */
export const INDENT_RAIL_CLASS = "flex flex-col border-border border-solid";
export const INDENT_RAIL_STYLE = {
  marginLeft: "1px",
  paddingLeft: "19px",
  borderLeftWidth: "1px",
} as const;

export function IndentRail(props: { children?: Child }): Child {
  return (
    <div class={INDENT_RAIL_CLASS} style={INDENT_RAIL_STYLE}>
      {props.children}
    </div>
  );
}
