import { describe, expect, it } from "vitest";
import { isUserScroll } from "./visibility";

function sample(offset: number, contentSize = 2000, viewportSize = 500) {
  return { offset, viewportSize, contentSize };
}

describe("isUserScroll", () => {
  it("treats an offset change at unchanged sizes as a user scroll", () => {
    expect(isUserScroll(sample(1500), sample(1380))).toBe(true);
    expect(isUserScroll(sample(400), sample(460))).toBe(true);
  });

  it("ignores following streamed output to the new bottom", () => {
    expect(isUserScroll(sample(1500, 2000), sample(1600, 2100))).toBe(false);
  });

  it("ignores following the bottom when the viewport shrinks", () => {
    expect(isUserScroll(sample(1500, 2000, 500), sample(1540, 2000, 460))).toBe(false);
  });

  it("only records the first scroll event as the baseline", () => {
    expect(isUserScroll(null, sample(1500))).toBe(false);
  });

  it("ignores scroll events that leave the offset unchanged", () => {
    expect(isUserScroll(sample(1500), sample(1500))).toBe(false);
  });
});
