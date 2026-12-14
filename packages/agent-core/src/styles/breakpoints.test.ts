import { afterEach, describe, expect, it, vi } from "vitest";

type Listener = (event: { matches: boolean }) => void;

/** A window whose `(min-width)` queries follow its width and report changes like a browser's. */
function installWindow(initialWidth: number) {
  let width = initialWidth;
  const queries: { min: number; matches: boolean; listeners: Set<Listener> }[] = [];
  vi.stubGlobal("matchMedia", (media: string) => {
    const min = Number(/^\(min-width: (\d+)px\)$/.exec(media)?.[1] ?? Number.NaN);
    const query = { min, matches: width >= min, listeners: new Set<Listener>() };
    queries.push(query);
    return {
      media,
      get matches() {
        return query.matches;
      },
      addEventListener: (_type: string, listener: Listener) => query.listeners.add(listener),
      removeEventListener: (_type: string, listener: Listener) => query.listeners.delete(listener),
    };
  });
  return {
    resize(next: number) {
      width = next;
      for (const query of queries) {
        const matches = width >= query.min;
        if (matches === query.matches) continue;
        query.matches = matches;
        for (const listener of query.listeners) listener({ matches });
      }
    },
  };
}

/** Loads the App's breakpoints on a fresh window, as a page load does. */
async function load(width: number) {
  const window = installWindow(width);
  vi.resetModules();
  const breakpoints = await import("@stoa/agent-core/styles/breakpoints");
  const layout = await import("@stoa/agent-core/constants/layout");
  return { window, ...breakpoints, ...layout };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("breakpoint", () => {
  it.each([
    [0, "xs"],
    [575, "xs"],
    [576, "sm"],
    [599, "sm"],
    [600, "md"],
    [991, "md"],
    [992, "lg"],
    [1199, "lg"],
    [1200, "xl"],
    [1440, "xl"],
  ])(
    "reports the breakpoint of the widest matching min-width at width %i",
    async (width, expected) => {
      const { breakpoint, isNarrowWindow, BREAKPOINTS } = await load(width);
      expect(BREAKPOINTS).toEqual({ xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 });
      expect([breakpoint(), isNarrowWindow()]).toEqual([expected, width < 600]);
    },
  );

  it("is followed by views across breakpoints", async () => {
    const { window, breakpoint, isNarrowWindow } = await load(390);
    // The reactive runtime the freshly loaded breakpoints use.
    const { effect, root } = await import("@stoa/view/reactive");
    let seen: [string | undefined, boolean] | undefined;
    const dispose = root((dispose) => {
      effect(() => {
        seen = [breakpoint(), isNarrowWindow()];
      });
      return dispose;
    });
    const settled = [seen];
    for (const width of [600, 1012, 1440, 599, 360]) {
      window.resize(width);
      settled.push(seen);
    }
    expect(settled).toEqual([
      ["xs", true],
      ["md", false],
      ["lg", false],
      ["xl", false],
      ["sm", true],
      ["xs", true],
    ]);
    dispose();
  });
});
