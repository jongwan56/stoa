import { describe, expect, it } from "vitest";

import {
  canPromoteDirectRoute,
  restoredViewportLine,
  scrollbackOffsetFromBottom,
} from "./terminal-route";

describe("terminal route selection", () => {
  it("allows only one direct route to replace relay", () => {
    expect(canPromoteDirectRoute("relay")).toBe(true);
    expect(canPromoteDirectRoute("loopback")).toBe(false);
    expect(canPromoteDirectRoute("webrtc")).toBe(false);
  });

  it("preserves each client's relative scroll position across a snapshot", () => {
    const offset = scrollbackOffsetFromBottom(720, 1_000);
    expect(offset).toBe(280);
    expect(restoredViewportLine(1_100, offset)).toBe(820);
    expect(restoredViewportLine(100, 280)).toBe(0);
  });
});
