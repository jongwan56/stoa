import { vi } from "vitest";

// The tests read as a Korean-speaking browser does: Stoa's words load in Korean, as most
// assertions expect. Tests of another language build their own words (`createText`).
Object.defineProperty(globalThis.navigator, "languages", {
  configurable: true,
  value: ["ko-KR", "ko"],
});

// Most component fixtures assume a registered Host. The Host operation tests use the real gate.
vi.mock("./host-operations", async (load) => ({
  ...(await load<typeof import("./host-operations")>()),
  hostReady: () => true,
  requireHost: async () => {},
}));

// JSDOM has no media queries; the real platform remains covered by isolated Chromium QA.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  });
}
if (typeof window !== "undefined" && !window.screen.orientation) {
  Object.defineProperty(window.screen, "orientation", {
    configurable: true,
    value: { type: "landscape-primary", angle: 0, addEventListener() {}, removeEventListener() {} },
  });
}
if (typeof window !== "undefined") {
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    writable: true,
    value: {
      escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`),
      supports: () => false,
      highlights: new Map(),
    },
  });
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    writable: true,
    value: class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  });
}

if (typeof window !== "undefined") {
  if (!HTMLElement.prototype.scrollTo)
    HTMLElement.prototype.scrollTo = function (optionsOrX?: ScrollToOptions | number, y?: number) {
      this.scrollTop =
        typeof optionsOrX === "object" ? (optionsOrX.top ?? this.scrollTop) : (y ?? this.scrollTop);
      this.dispatchEvent(new Event("scroll"));
    };
  if (!window.PointerEvent)
    window.PointerEvent = class extends MouseEvent {
      pointerId: number;
      pointerType: string;
      isPrimary: boolean;
      constructor(type: string, options: PointerEventInit = {}) {
        super(type, options);
        this.pointerId = options.pointerId ?? 0;
        this.pointerType = options.pointerType ?? "mouse";
        this.isPrimary = options.isPrimary ?? true;
      }
    } as typeof PointerEvent;
}
