import { createReadingAnchor } from "@stoa/agent-core/reading-position";
import { describe, expect, it } from "vitest";

const box = (id: string, top: number, height: number) => ({ id, top, height });
const lead = box("lead", 0, 500);
const reader = box("reader", 500, 500);
const later = box("later", 1000, 500);
const original = [lead, reader, later];
const prepend = (amount: number) =>
  original.map(({ id, top, height }) => box(id, top + amount, height));

function watching(top = 600) {
  const anchor = createReadingAnchor();
  anchor.reconcile(top, original);
  return anchor;
}

describe("holding a reading position while native pages render", () => {
  it("keeps a folded landmark until the replacement row commits", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(0, [box("step", 32, 45)]);
    const replacements = new Map([["step", "turn"]]);
    const replacement = box("turn", 832, 70);

    expect(anchor.getRowId(replacements)).toBe("turn");
    expect(anchor.project(0, replacement, replacements)).toBe(800);
    expect(anchor.reconcile(0, [], false, replacements)).toBe(0);
    expect(anchor.getRowId()).toBe("step");
    expect(anchor.reconcile(0, [replacement], false, replacements)).toBe(800);
    expect(anchor.getRowId()).toBe("turn");
    expect(anchor.reconcile(800, [replacement], false, replacements)).toBe(800);
  });

  it("keeps wheel movement both before and after a committed prepend", () => {
    const anchor = watching();
    const page = prepend(1200);
    expect(anchor.reconcile(450, page)).toBe(1650);
    expect(anchor.reconcile(1575, page)).toBe(1575);
  });

  it.each([
    {
      change: "above",
      after: [box("lead", 0, 625), box("reader", 625, 500), box("later", 1125, 500)],
      offset: 725,
    },
    {
      change: "reader",
      after: [lead, box("reader", 500, 630), box("later", 1130, 500)],
      offset: 600,
    },
    { change: "later", after: [lead, reader, box("later", 1000, 880)], offset: 600 },
  ])("adjusts for growth in the $change row", ({ after, offset }) => {
    expect(watching().reconcile(600, after)).toBe(offset);
  });

  it.each([
    {
      edge: "top",
      pinAt: 600,
      browserAt: 600,
      changed: [lead, box("reader", 500, 700), box("later", 1200, 500)],
      offset: 800,
    },
    {
      edge: "bottom",
      pinAt: 600,
      browserAt: 600,
      changed: [lead, reader, box("later", 1000, 625)],
      offset: 725,
    },
    {
      edge: "bottom",
      pinAt: 900,
      browserAt: 770,
      changed: [lead, reader, box("later", 1000, 290)],
      offset: 690,
    },
  ] as const)(
    "holds the $edge disclosure at $pinAt even when the browser moves to $browserAt",
    ({ edge, pinAt, browserAt, changed, offset }) => {
      const anchor = watching(pinAt);
      anchor.pin(later, edge, pinAt);
      expect(anchor.reconcile(browserAt, changed)).toBe(offset);
    },
  );

  it("does not transfer the reading landmark to a newly measured row above it", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(0, [box("reader", 40, 100)]);
    expect(anchor.reconcile(0, [box("new", 1000, 70), box("reader", 1070, 100)])).toBe(1030);
    const stable = [box("new", 1000, 120), box("reader", 1120, 100)];
    expect(anchor.reconcile(1030, stable)).toBe(1080);
    expect(anchor.getRowId()).toBe("reader");
    expect(anchor.reconcile(1000, stable, true)).toBe(1000);
    expect(anchor.getRowId()).toBe("new");
  });

  it("waits until the virtualized reading row appears again", () => {
    const anchor = watching();
    expect(anchor.reconcile(600, [later])).toBe(600);
    expect(anchor.getRowId()).toBe("reader");
    expect(anchor.reconcile(600, prepend(900))).toBe(1500);
  });

  it("can predict the next visible range repeatedly without moving the committed landmark", () => {
    const anchor = watching();
    const page = prepend(700);
    const pending = page.find(({ id }) => id === "reader");
    expect(anchor.project(430, pending)).toBe(1130);
    expect(anchor.project(430, pending)).toBe(1130);
    expect(anchor.reconcile(430, page, true)).toBe(1130);
    expect(anchor.getRowId()).toBe("lead");
  });

  it("changes the landmark immediately when the user scrolls", () => {
    const anchor = watching();
    anchor.scroll(440);
    expect(anchor.getRowId()).toBe("lead");
    expect(anchor.reconcile(440, prepend(800))).toBe(1240);
    expect(anchor.getRowId()).toBe("lead");
  });

  it("lets explicit navigation abandon the old landmark", () => {
    const anchor = watching();
    anchor.observe([]);
    expect(anchor.getRowId()).toBeNull();
    expect(anchor.reconcile(0, prepend(750))).toBe(0);
  });
});
