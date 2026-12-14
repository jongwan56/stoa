import { SPACING } from "@stoa/agent-core/ui-tokens";
import type { Child } from "@stoa/view";
import { ChevronRight } from "@/ui/icons";

/**
 * How a row of a workspace tree (the Files explorer) is measured, in px, kept in one place so the
 * trees and the toolbars over them line up.
 */
export const TREE_ROW = {
  /** How much deeper each level of the tree starts. */
  indent: 12,
  /** Where a top-level row's content starts. */
  inset: SPACING[3],
  /** Above and below a row's content. */
  block: SPACING[1.5],
  /** A row's icon or chevron. */
  glyph: 16,
  /** The spinner of a folder being listed. */
  spinner: 14,
  /** Between the icon and the name. */
  glyphGap: SPACING[2],
} as const;

/** How far the last glyph of a Pane header, toolbar or tree row stays from the Pane's edge. */
export const PANE_EDGE_INSET = SPACING[2];

/** Where a row's content starts at `depth` levels into the tree. */
export function treeRowInset(depth: number): number {
  return TREE_ROW.inset + depth * TREE_ROW.indent;
}

/** A folder row's muted chevron: pointing right while closed, turned down while open. */
export function TreeChevron(props: { expanded: boolean }): Child {
  return (
    <ChevronRight
      size={TREE_ROW.glyph}
      class="shrink-0 text-muted-foreground data-[expanded=true]:rotate-90"
      ref={(svg) => svg.setAttribute("data-expanded", String(props.expanded))}
    />
  );
}
