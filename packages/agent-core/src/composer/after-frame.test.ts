import { publishAfterFrame } from "@stoa/agent-core/after-frame";
import { expect, test } from "vitest";

/** A frame the test ends by hand: what was scheduled in it runs on `end()`. */
function frames() {
  let queued: (() => void)[] = [];
  return {
    schedule(task: () => void) {
      queued.push(task);
      return () => {
        queued = queued.filter((other) => other !== task);
      };
    },
    end() {
      const due = queued;
      queued = [];
      for (const task of due) task();
    },
    waiting: () => queued.length,
  };
}

test("keystrokes in one frame reach the store once, with the last text", () => {
  const frame = frames();
  const saved: string[] = [];
  const typing = publishAfterFrame((text: string) => saved.push(text), frame.schedule);
  for (const text of ["h", "he", "hel"]) typing.stage(text);
  expect(frame.waiting()).toBe(1);
  expect(saved).toEqual([]);
  frame.end();
  expect(saved).toEqual(["hel"]);
  typing.stage("help");
  frame.end();
  expect(saved).toEqual(["hel", "help"]);
});

test("a page that hides saves what is staged at once, and the frame then saves nothing", () => {
  const frame = frames();
  const saved: string[] = [];
  const typing = publishAfterFrame((text: string) => saved.push(text), frame.schedule);
  typing.stage("unsent");
  typing.flush();
  expect(saved).toEqual(["unsent"]);
  frame.end();
  typing.flush();
  expect(saved).toEqual(["unsent"]);
});

test("a send drops what is staged, so the emptied draft is not written back", () => {
  const frame = frames();
  const saved: string[] = [];
  const typing = publishAfterFrame((text: string) => saved.push(text), frame.schedule);
  typing.stage("sent text");
  typing.cancel();
  frame.end();
  expect(saved).toEqual([]);
});
