import { expect, test } from "vitest";
import { composerRails } from "./toolbar-rails";

test("the touch composer aligns its attachment glyph with the text and centers its Send in the corner", () => {
  const touch = composerRails("touch");
  const discWidth = 36;
  const iconInk = (14 / 24) * 20 + 1.75;
  expect(discWidth / 2 - touch.attachReach).toBeCloseTo(iconInk / 2);
  expect(touch.inset - touch.sendReach).toBe(8);
  expect(touch.radius - discWidth / 2).toBe(8);
});

test("pointer controls allow the same overhang on both sides of the editor", () => {
  const pointer = composerRails("pointer");
  expect([pointer.attachReach, pointer.sendReach]).toEqual([6, 6]);
  expect([pointer.inset, pointer.top, pointer.bottom, pointer.radius]).toEqual([16, 16, 12, 12]);
});
