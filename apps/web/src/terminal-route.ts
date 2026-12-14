export type TerminalRouteName = "relay" | "loopback" | "webrtc" | "native";

export function canPromoteDirectRoute(activeRoute: TerminalRouteName): boolean {
  return activeRoute === "relay";
}

export function scrollbackOffsetFromBottom(viewportY: number, baseY: number): number {
  return Math.max(0, baseY - viewportY);
}

export function restoredViewportLine(baseY: number, offsetFromBottom: number): number {
  return Math.max(0, baseY - offsetFromBottom);
}
