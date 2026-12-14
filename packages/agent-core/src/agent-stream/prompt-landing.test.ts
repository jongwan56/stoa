import { createLanding } from "@stoa/agent-core/prompt-landing";
import { expect, test } from "vitest";

function transcript(height = 120, contentHeight = 2_000, initialTop = 300) {
  const screenTop = 42;
  const mountedRows = new Map<string, number>();
  const frames = new Map<number, () => void>();
  const intent = new Set<() => void>();
  const positions: number[] = [];
  const measured: string[] = [];
  let token = 0;
  let scrollTop = initialTop;
  const controller = createLanding({
    frame(task) {
      frames.set(++token, task);
      return token;
    },
    cancelFrame: (id) => frames.delete(id),
    list: {
      messageTop(id) {
        measured.push(id);
        const y = mountedRows.get(id);
        return y === undefined ? null : screenTop + y - scrollTop;
      },
      listTop: () => screenTop,
      scrolling: () => ({ scrollTop, clientHeight: height, scrollHeight: contentHeight }),
      scrollTo(y) {
        scrollTop = Math.min(Math.max(0, y), contentHeight - height);
        positions.push(scrollTop);
      },
      onReaderScroll(listener) {
        intent.add(listener);
        return () => intent.delete(listener);
      },
    },
  });
  return {
    controller,
    mountedRows,
    positions,
    measured,
    frames,
    intent,
    sample() {
      for (const [id, step] of [...frames]) {
        frames.delete(id);
        step();
      }
    },
  };
}

test("landing follows the intended message when the virtual row mounts and shifts", () => {
  const view = transcript();
  view.controller.start("older-prompt");
  view.sample();
  expect(view.positions).toEqual([]);

  view.mountedRows.set("older-prompt", 470);
  view.sample();
  view.mountedRows.set("older-prompt", 491);
  view.sample();
  expect(view.positions).toEqual([462, 483]);

  view.sample();
  expect(view.controller.active()).toBe(true);
  view.sample();
  expect(view.frames.size).toBe(0);
  expect(view.intent.size).toBe(0);
});

test("a prompt near the end stays reachable with the browser clamped at the bottom", () => {
  const view = transcript(180, 500, 280);
  view.mountedRows.set("recent-prompt", 460);
  view.controller.start("recent-prompt");
  view.sample();
  expect(view.positions).toEqual([320]);
  expect(view.controller.active()).toBe(false);
});

test("manual scrolling cancels the pending landing before another write", () => {
  const view = transcript();
  view.mountedRows.set("earlier", 200);
  view.controller.start("earlier");
  for (const listener of view.intent) listener();
  view.sample();
  expect(view.positions).toEqual([]);
  expect(view.measured).toEqual([]);
  expect(view.intent.size).toBe(0);
});

test("a message that never mounts uses a bounded number of frames", () => {
  const view = transcript();
  view.controller.start("unmounted");
  for (let frame = 0; frame < 24; frame++) view.sample();
  expect(view.measured).toHaveLength(24);
  expect(view.frames.size).toBe(0);
  expect(view.controller.active()).toBe(false);
});

test("a newer request replaces an outstanding jump before measuring anything", () => {
  const view = transcript();
  view.mountedRows.set("newer", 308);
  view.controller.start("older");
  view.controller.start("newer");
  view.sample();
  expect(view.measured).toEqual(["newer"]);
  expect(view.intent.size).toBe(1);
  view.controller.cancel();
  expect(view.intent.size).toBe(0);
});
