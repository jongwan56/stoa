import { createShortcutRouter, type ShortcutHandler } from "@stoa/agent-core/shortcut-router";
import { expect, test } from "vitest";

const focus = { id: "message-input.focus" } as const;

/** A handler for `actions` that notes in `offered` each action it is asked to take. */
function answering(
  offered: string[],
  id: string,
  priority: number,
  {
    takes = true,
    active,
  }: {
    takes?: boolean;
    active?: () => boolean;
  } = {},
): ShortcutHandler {
  return {
    id,
    priority,
    actions: [focus.id],
    active,
    take() {
      offered.push(id);
      return takes;
    },
  };
}

test("an action goes to the newest of equal handlers first and on to the next when declined", () => {
  const router = createShortcutRouter();
  const offered: string[] = [];
  router.add(answering(offered, "older", 1));
  router.add(answering(offered, "newer", 1, { takes: false }));
  router.add(answering(offered, "asleep", 5, { active: () => false }));
  expect(router.run(focus)).toBe(true);
  // The inactive handler is passed over without being asked.
  expect(offered).toEqual(["newer", "older"]);
});

test("a higher priority is asked before a newer handler", () => {
  const router = createShortcutRouter();
  const offered: string[] = [];
  router.add(answering(offered, "high", 9));
  router.add(answering(offered, "newest", 1));
  expect(router.run(focus)).toBe(true);
  expect(offered).toEqual(["high"]);
});

test("an action nobody handles, or everybody declines, is not taken", () => {
  const router = createShortcutRouter();
  const offered: string[] = [];
  expect(router.run(focus)).toBe(false);
  router.add(answering(offered, "composer", 1, { takes: false }));
  expect(router.run(focus)).toBe(false);
  expect(offered).toEqual(["composer"]);
});

test("adding under the same id replaces the handler, and removing the old one keeps the new", () => {
  const router = createShortcutRouter();
  const offered: string[] = [];
  const removeOld = router.add(answering(offered, "composer", 1));
  const removeNew = router.add(answering(offered, "composer", 1, { takes: false }));
  expect(router.run(focus)).toBe(false);
  expect(offered).toEqual(["composer"]);
  removeOld();
  expect(router.run(focus)).toBe(false);
  expect(offered).toEqual(["composer", "composer"]);
  removeNew();
  expect(router.run(focus)).toBe(false);
  expect(offered).toEqual(["composer", "composer"]);
});
