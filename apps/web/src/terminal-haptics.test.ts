// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({ native: false, haptic: vi.fn() }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => state.native,
    getPlatform: () => "android",
  },
  registerPlugin: () => ({ keyboardHaptic: state.haptic }),
}));
const vibrate = vi.fn(() => true);
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.native = false;
  state.haptic.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "vibrate");
});

test("browser feedback is short and unsupported vibration never blocks input", async () => {
  const { terminalKeyHaptic } = await import("./native-bridge");
  terminalKeyHaptic();
  expect(vibrate).toHaveBeenCalledWith(8);
  vibrate.mockImplementationOnce(() => {
    throw new Error("blocked");
  });
  expect(terminalKeyHaptic).not.toThrow();
  Reflect.deleteProperty(navigator, "vibrate");
  expect(terminalKeyHaptic).not.toThrow();
});

test("the Android app uses native keyboard feedback instead of browser vibration", async () => {
  state.native = true;
  const { terminalKeyHaptic } = await import("./native-bridge");
  terminalKeyHaptic();
  await vi.waitFor(() => expect(state.haptic).toHaveBeenCalledOnce());
  expect(vibrate).not.toHaveBeenCalled();
});

test("native failure falls back without an unhandled rejection", async () => {
  state.native = true;
  state.haptic.mockRejectedValueOnce(new Error("unavailable"));
  const { terminalKeyHaptic } = await import("./native-bridge");
  terminalKeyHaptic();
  await vi.waitFor(() => expect(vibrate).toHaveBeenCalledOnce());
});
