import type { TriggerEdge } from "./stream-viewport";

type RowBox = { id: string; top: number; height: number };
type Landmark = { id: string; edge: TriggerEdge; measured: number; atToggle?: number };
export type ReadingRowReplacements = { get(id: string): string | undefined };

const readerInset = 8;

function position({ top, height }: RowBox, edge: TriggerEdge) {
  return edge === "bottom" ? top + height : top;
}

function asReader(row: RowBox | undefined): Landmark | undefined {
  return row && { id: row.id, measured: row.top, edge: "top" };
}

export function createReadingAnchor() {
  let previous: Landmark | undefined;
  let measured: readonly RowBox[] = [];

  const visibleAt = (top: number) =>
    measured.find((row) => position(row, "bottom") > top + readerInset);
  const getRowId = (replacements?: ReadingRowReplacements) =>
    previous ? (replacements?.get(previous.id) ?? previous.id) : null;

  function correction(top: number, named: RowBox) {
    if (!previous) return top;
    return (previous.atToggle ?? top) + position(named, previous.edge) - previous.measured;
  }

  return {
    getRowId,
    getReadingRowId(top: number) {
      return (visibleAt(top) ?? measured.at(-1))?.id ?? null;
    },
    project(top: number, row: RowBox | undefined, replacements?: ReadingRowReplacements) {
      return row && row.id === getRowId(replacements) ? correction(top, row) : top;
    },
    observe(rows: readonly RowBox[]) {
      measured = rows;
      previous = undefined;
    },
    pin(row: RowBox, edge: TriggerEdge, scrollTop: number) {
      previous = { id: row.id, edge, measured: position(row, edge), atToggle: scrollTop };
    },
    scroll(top: number) {
      previous = asReader(visibleAt(top));
    },
    reconcile(
      top: number,
      rows: readonly RowBox[],
      userScrolled = false,
      replacements?: ReadingRowReplacements,
    ): number {
      measured = rows;
      const id = getRowId(replacements);
      const stillShown = id === null ? undefined : rows.find((row) => row.id === id);
      // A virtualized landmark can take another commit to mount.
      if (previous && !stillShown && !userScrolled) return top;
      const adjusted = stillShown ? correction(top, stillShown) : top;
      const reader = stillShown && !userScrolled ? stillShown : visibleAt(adjusted);
      previous = asReader(reader);
      return adjusted;
    },
  };
}
