import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { NativeBridgeError, parseNativeEnvironment } from "./native-bridge";

const desktopSource = new URL("../../desktop/src-tauri/src/main.rs", import.meta.url);
const androidSource = new URL(
  "../../android/android/app/src/main/java/app/stoa/StoaNativePlugin.java",
  import.meta.url,
);

/** Capability names a native shell's source reports, read from its handshake code. */
function shellCapabilities(source: URL, pattern: RegExp) {
  return [...readFileSync(source, "utf8").matchAll(pattern)].map((match) => match[1] ?? "");
}

const valid = {
  protocolMajor: 2,
  protocolMinor: 0,
  shellVersion: "0.2.6",
  platform: "macos",
  appOrigin: "https://stoa.example.com",
  capabilities: ["windowV1", "terminalIpcV1"],
};

describe("native bridge handshake", () => {
  // The Server image builds the Web without the native shells; the repository checks them.
  it.skipIf(!existsSync(desktopSource) || !existsSync(androidSource))(
    "knows every capability the Desktop and Android shells report",
    () => {
      // A capability this Web does not know is ignored, so a shell feature reaches only the Web
      // that ships with it.
      const desktop = shellCapabilities(desktopSource, /"([a-zA-Z]+V\d+)"/g).filter((name) =>
        /^[a-z]/.test(name),
      );
      const android = shellCapabilities(androidSource, /capabilities\.put\("([a-zA-Z]+V\d+)"\)/g);
      expect(desktop).toContain("errorNotificationV1");
      expect(android).toContain("pushV1");
      for (const [platform, capabilities] of [
        ["macos", desktop],
        ["android", android],
      ] as const)
        expect(
          parseNativeEnvironment({ ...valid, platform, capabilities }, valid.appOrigin)
            .capabilities,
        ).toEqual(capabilities);
    },
  );

  it("accepts the exact origin and known additive capabilities", () => {
    expect(parseNativeEnvironment(valid, valid.appOrigin)).toEqual(valid);
    expect(
      parseNativeEnvironment(
        {
          ...valid,
          protocolMinor: 2,
          capabilities: [...valid.capabilities, "systemWindowControlsV1", "agentLoopbackV1"],
          windowChrome: {
            kind: "systemOverlay",
            leftInset: 0,
            rightInset: 138,
            height: 32,
          },
        },
        valid.appOrigin,
      ).windowChrome,
    ).toEqual({ kind: "systemOverlay", leftInset: 0, rightInset: 138, height: 32 });
  });

  it("accepts and validates the local Daemon identity", () => {
    const localDaemonId = "019c1234-5678-7abc-8def-0123456789ab";
    expect(parseNativeEnvironment({ ...valid, localDaemonId }, valid.appOrigin).localDaemonId).toBe(
      localDaemonId,
    );
    expect(() =>
      parseNativeEnvironment({ ...valid, localDaemonId: "not-a-uuid" }, valid.appOrigin),
    ).toThrow("invalid");
  });

  it("fails closed for a different origin or protocol major", () => {
    expect(() => parseNativeEnvironment(valid, "https://evil.example")).toThrowError(
      NativeBridgeError,
    );
    expect(() => parseNativeEnvironment({ ...valid, protocolMajor: 1 }, valid.appOrigin)).toThrow(
      "업데이트",
    );
  });

  it("ignores capabilities from a newer shell and rejects malformed fields", () => {
    // Each Server serves its own Web, so a shell newer than one Server's page must still work there.
    expect(
      parseNativeEnvironment(
        { ...valid, capabilities: [...valid.capabilities, "filesystemAll"] },
        valid.appOrigin,
      ).capabilities,
    ).toEqual(valid.capabilities);
    expect(() => parseNativeEnvironment({ ...valid, capabilities: [1] }, valid.appOrigin)).toThrow(
      "fields",
    );
    expect(() =>
      parseNativeEnvironment({ ...valid, windowChrome: { kind: "overlay" } }, valid.appOrigin),
    ).toThrow("fields");
    expect(() => parseNativeEnvironment(null, valid.appOrigin)).toThrow("invalid");
  });
});
