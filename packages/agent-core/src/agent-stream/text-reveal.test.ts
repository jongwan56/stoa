import {
  ANSWER_FPS,
  advance,
  CATCH_UP_MS,
  graphemeStart,
  isRevealed,
  nextFrame,
  retarget,
  revealAll,
  revealStep,
  shownText,
} from "@stoa/agent-core/text-reveal";
import { describe, expect, test } from "vitest";

const frame = 16;

describe("how much a frame shows", () => {
  test("nothing without hidden text or without time passing", () => {
    for (const [hidden, elapsed] of [
      [0, frame],
      [-5, frame],
      [100, 0],
      [100, -frame],
    ] as const)
      expect(revealStep(hidden, elapsed)).toBe(0);
  });

  test("a share of the hidden text in proportion to the time, at least one unit, at most all", () => {
    expect(revealStep(240, CATCH_UP_MS / 2)).toBe(120);
    expect(revealStep(42, CATCH_UP_MS)).toBe(42);
    expect(revealStep(42, 20 * CATCH_UP_MS)).toBe(42);
    expect(revealStep(1, 1)).toBe(1);
    expect(revealStep(2, 0.01)).toBe(1);
    expect(revealStep(300, frame)).toBeGreaterThan(revealStep(30, frame));
  });

  test("bursts of different sizes drain within the catch-up time, none shown all at once", () => {
    let hidden = 0;
    let biggest = 0;
    const bursts = [5, 180, 2, 310, 9, 75, 260, 14];
    for (const burst of bursts) {
      hidden += burst;
      for (let frames = 0; frames < 4 && hidden > 0; frames++) {
        const step = revealStep(hidden, frame);
        expect(step).toBeGreaterThan(0);
        expect(step).toBeLessThanOrEqual(hidden);
        biggest = Math.max(biggest, step);
        hidden -= step;
      }
    }
    let frames = 0;
    while (hidden > 0 && frames++ < 120) hidden -= revealStep(hidden, frame);
    expect(hidden).toBe(0);
    expect(biggest).toBeLessThan(Math.max(...bursts) / 2);
  });

  test("the answer clock skips intervening frames without drifting on a fast display", () => {
    let last: number | null = null;
    let ticks = 0;
    for (let time = 0; time < 1000; time += 5) {
      const tick = nextFrame(last, time, ANSWER_FPS);
      if (tick) {
        last = tick.at;
        ticks++;
      }
    }
    expect(ticks).toBe(20);
  });

  test("a faster display still gets at most 60 frames a second", () => {
    expect(nextFrame(null, 500)).toEqual({ elapsedMs: 1000 / 60, at: 500 });
    expect(nextFrame(500, 508)).toBeNull();
    const late = nextFrame(500, 517);
    expect(late?.elapsedMs).toBe(17);
    expect(late?.at).toBeCloseTo(500 + 1000 / 60, 5);
  });
});

describe("where text may be cut", () => {
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  test.each([
    "plain words",
    "x🧭y",
    "café!",
    "a👨‍👩‍👦b",
    "👋🏽 hi",
    "go ✈️ now",
    "fly 🇯🇵 soon",
    "말b",
    "aकःb",
    "one\r\ntwo",
  ])("every cut of %s falls between graphemes", (text) => {
    const starts = [...segmenter.segment(text)].map(({ index }) => index).concat(text.length);
    for (let cut = -1; cut <= text.length + 1; cut++) {
      const expected = starts.findLast((start) => start <= cut) ?? 0;
      expect(graphemeStart(text, cut)).toBe(expected);
    }
  });

  test.each([
    ["Flag: 🇫", "Flag: "],
    ["Flag: 🇫🇷", "Flag: 🇫🇷"],
    ["🇫🇷🇩🇪", "🇫🇷🇩🇪"],
    ["🇫🇷🇩", "🇫🇷"],
    ["Joined: 👨‍", "Joined: 👨"],
    [`Half: ${String.fromCharCode(0xd83e)}`, "Half: "],
    ["Nothing special", "Nothing special"],
    ["", ""],
  ])("streaming text holds back a fragment the next delta may complete (%s)", (text, streamed) => {
    expect(shownText(revealAll(text), true)).toBe(streamed);
    expect(shownText(revealAll(text))).toBe(text);
  });
});

describe("a reply as it streams", () => {
  test("text already there, and text replaced by a shorter one, show at once", () => {
    const saved = revealAll("A reply from the record");
    expect(isRevealed(saved)).toBe(true);
    expect(shownText(saved)).toBe("A reply from the record");
    expect(shownText(retarget(saved, "Shorter"))).toBe("Shorter");
    expect(retarget(saved, saved.text)).toBe(saved);
  });

  test("text that grows shows over frames, and all of it once revealed whole", () => {
    const start = "Step ";
    const grown = start + "and more ".repeat(80);
    let reveal = retarget(revealAll(start), grown);
    expect(shownText(reveal)).toBe(start);
    reveal = advance(reveal, frame);
    const shown = shownText(reveal);
    expect(shown.length).toBeGreaterThan(start.length);
    expect(shown.length).toBeLessThan(grown.length);
    expect(shownText(revealAll(reveal.text))).toBe(grown);
  });

  test.each([
    ["Half ", "Half of the reply, then the rest."],
    ["Lights ", `Lights ${"🚥".repeat(70)} out`],
    ["e", `e${"̀".repeat(30)}z`],
  ])(
    "from %s every frame shows a whole-grapheme start of the text until all shows",
    (start, full) => {
      let reveal = retarget(revealAll(start), full);
      for (let frames = 0; frames < 90 && !isRevealed(reveal); frames++) {
        const shown = shownText(reveal);
        expect(full.startsWith(shown)).toBe(true);
        const lone = Array.from(shown).filter((point) => /^[\uD800-\uDFFF]$/.test(point));
        expect(lone).toEqual([]);
        reveal = advance(reveal, frame);
      }
      expect(isRevealed(reveal)).toBe(true);
      expect(shownText(reveal)).toBe(full);
    },
  );
});
