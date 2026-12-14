import { createCallDisclosure } from "@stoa/agent-core/call-disclosure";
import { effect, root } from "@stoa/view/reactive";
import { afterEach, expect, test } from "vitest";

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

/** Counts how often `read` gives a reader something new to draw. */
function watch(read: () => unknown): { draws: number } {
  const seen = { draws: -1 };
  disposers.push(
    root((dispose) => {
      effect(() => {
        read();
        seen.draws++;
      });
      return dispose;
    }),
  );
  return seen;
}

test("a call follows its initial state until the reader sets it", () => {
  const disclosure = createCallDisclosure();
  const row = watch(() => disclosure.isOpen("grep", true));
  expect(disclosure.isOpen("grep", true)).toBe(true);
  disclosure.setOpen("grep", false, false);
  expect(row.draws).toBe(1);
  expect(disclosure.isOpen("grep", true)).toBe(false);
  disclosure.setOpen("grep", false, false);
  expect(row.draws).toBe(1);
});

test.each([true, false])(
  "a lone call opened=%s hands its state to the run it later starts, without redrawing runs",
  (open) => {
    const disclosure = createCallDisclosure();
    const runs = watch(() => disclosure.openRuns());
    const before = disclosure.openRuns();
    disclosure.setOpen("build", open, true);
    expect(runs.draws).toBe(0);
    expect(disclosure.openRuns()).toBe(before);
    expect(before.has("build")).toBe(open);
  },
);

test("a run opens and closes on its own, leaving its calls as the reader set them", () => {
  const disclosure = createCallDisclosure();
  const runs = watch(() => disclosure.openRuns());
  const build = watch(() => disclosure.isOpen("build", false));
  const lint = watch(() => disclosure.isOpen("lint", false));
  disclosure.setOpen("build", true, true);
  for (const open of [false, true]) {
    const before = disclosure.openRuns();
    disclosure.setRunOpen("build", open);
    expect(disclosure.openRuns()).not.toBe(before);
    expect(disclosure.openRuns().has("build")).toBe(open);
    expect(disclosure.isOpen("build", false)).toBe(true);
  }
  expect(runs.draws).toBe(2);
  expect(build.draws).toBe(1);
  expect(lint.draws).toBe(0);
});

test("calls inside an open run change without touching the run", () => {
  const disclosure = createCallDisclosure();
  disclosure.setRunOpen("inspect", true);
  const runs = watch(() => disclosure.openRuns());
  for (const open of [true, false]) {
    disclosure.setOpen("inspect", open, false);
    expect(disclosure.isOpen("inspect", !open)).toBe(open);
    expect(disclosure.openRuns().has("inspect")).toBe(true);
  }
  expect(runs.draws).toBe(0);
});
