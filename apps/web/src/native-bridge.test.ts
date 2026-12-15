import { existsSync, readFileSync } from "node:fs";
import { registerConfirmDialogPresenter } from "@stoa/agent-core/utils/confirm-dialog";
import { describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return { ...actual, isTauri: tauriMocks.isTauri, invoke: tauriMocks.invoke };
});

import {
  LOCAL_PREVIEW_READ_CHUNK_BYTES,
  NativeBridgeError,
  openAppLink,
  openExternalUrl,
  parseNativeEnvironment,
  readLocalHostMediaRange,
} from "./native-bridge";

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

  it("splits coalesced PDF range reads into bounded base64 IPC chunks and honors abort", async () => {
    const total = 3 * LOCAL_PREVIEW_READ_CHUNK_BYTES + 524_288; // 3.5 MiB (3,670,016 bytes)
    const calls: { start: number; end: number }[] = [];
    tauriMocks.invoke
      .mockReset()
      .mockImplementation(
        async (_cmd: string, args: { request: { start: number; end: number } }) => {
          const { start, end } = args.request;
          calls.push({ start, end });
          expect(end - start).toBeLessThanOrEqual(LOCAL_PREVIEW_READ_CHUNK_BYTES);
          const buf = Buffer.alloc(end - start, (calls.length * 17) & 0xff);
          return buf.toString("base64");
        },
      );

    const bytes = await readLocalHostMediaRange({ token: "pdf-tok", start: 0, end: total });
    expect(calls).toEqual([
      { start: 0, end: LOCAL_PREVIEW_READ_CHUNK_BYTES },
      { start: LOCAL_PREVIEW_READ_CHUNK_BYTES, end: 2 * LOCAL_PREVIEW_READ_CHUNK_BYTES },
      { start: 2 * LOCAL_PREVIEW_READ_CHUNK_BYTES, end: 3 * LOCAL_PREVIEW_READ_CHUNK_BYTES },
      { start: 3 * LOCAL_PREVIEW_READ_CHUNK_BYTES, end: total },
    ]);
    expect(bytes.byteLength).toBe(total);
    expect(bytes[0]).toBe(17);
    expect(bytes[LOCAL_PREVIEW_READ_CHUNK_BYTES]).toBe(34);
    expect(bytes[total - 1]).toBe(68);

    // Aborting mid-range stops issuing further IPC reads.
    const abort = new AbortController();
    calls.length = 0;
    tauriMocks.invoke
      .mockReset()
      .mockImplementation(
        async (_cmd: string, args: { request: { start: number; end: number } }) => {
          calls.push({ start: args.request.start, end: args.request.end });
          abort.abort();
          return Buffer.alloc(args.request.end - args.request.start, 1).toString("base64");
        },
      );
    await expect(
      readLocalHostMediaRange({
        token: "pdf-tok",
        start: 0,
        end: total,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
  });
});

it("keeps Stoa open when handing an app address to a browser without URL.parse", async () => {
  const open = vi.fn();
  const stop = registerConfirmDialogPresenter(async () => true);
  vi.stubGlobal("window", { open });
  vi.stubGlobal("URL", class extends URL {});
  Object.defineProperty(URL, "parse", { value: undefined });
  try {
    await openAppLink("slack://open");
    expect(open).toHaveBeenCalledExactlyOnceWith("slack://open", "_blank", "noopener,noreferrer");
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it("requires confirmation before a device handoff and reports a missing handler", async () => {
  vi.stubGlobal("window", { location: new URL(valid.appOrigin) });
  tauriMocks.isTauri.mockReturnValue(true);
  const ask = vi.fn(async () => false);
  const stop = registerConfirmDialogPresenter(ask);
  try {
    tauriMocks.invoke.mockReset().mockResolvedValueOnce({
      ...valid,
      appOrigin: window.location.origin,
      capabilities: ["appLinkV1"],
    });
    await expect(openAppLink("javascript:alert(1)")).rejects.toThrow();
    await expect(openExternalUrl("slack://open")).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    await openAppLink("slack://open");
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ message: "slack://open" }));
    expect(tauriMocks.invoke.mock.calls).toEqual([["native_environment"]]);
    ask.mockResolvedValue(true);
    tauriMocks.invoke.mockRejectedValueOnce("NO_HANDLER");
    await expect(openAppLink("slack://open")).rejects.toThrow("이 링크를 열 수 있는 앱이 없습니다");
    expect(tauriMocks.invoke).toHaveBeenLastCalledWith("external_url_open", {
      url: "slack://open",
      appLink: true,
    });
  } finally {
    vi.unstubAllGlobals();
    stop();
    tauriMocks.isTauri.mockReturnValue(false);
  }
});
