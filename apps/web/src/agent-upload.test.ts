// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentCommandRejected } from "./agent-message-receipt";
import { type UploadCommand, uploadAttachment, uploadMetadata } from "./agent-upload";

const platform = vi.hoisted(() => ({ android: false }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => platform.android,
    getPlatform: () => (platform.android ? "android" : "web"),
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom's Blob cannot be read back for hashing.
  vi.stubGlobal("Blob", NodeBlob);
  platform.android = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A Pane channel that opens on request and stores what it is sent. */
function channel(open = false) {
  const waiting: Array<() => void> = [];
  const sent: UploadCommand[] = [];
  return {
    sent,
    open() {
      open = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
    whenReady: vi.fn((signal: AbortSignal) =>
      open
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            waiting.push(resolve);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
    ),
    send: vi.fn(async (command: UploadCommand) => {
      sent.push(command);
      if (command.type !== "uploadComplete") return undefined;
      const start = sent.find((item) => item.type === "uploadStart");
      return start?.type === "uploadStart" ? start.attachment : undefined;
    }),
  };
}

const file = () => ({
  fileName: "clip.mp4",
  mimeType: "video/mp4",
  blob: new Blob([new Uint8Array([1, 2, 3])]),
});

function native(isActive: boolean) {
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive } }));
}

test("reports NFC names and a generic type for files the picker could not classify", () => {
  const name = "회의록 초안.md".normalize("NFD");
  expect(uploadMetadata(name, "")).toEqual({
    name: "회의록 초안.md".normalize("NFC"),
    mime: "application/octet-stream",
  });
  expect(uploadMetadata("diagram.png", "image/png")).toEqual({
    name: "diagram.png",
    mime: "image/png",
  });
});

test("an Android upload waits for its channel only while the app can connect", async () => {
  platform.android = true;
  const pane = channel();
  let settled = false;
  const upload = uploadAttachment(pane, file()).finally(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(pane.whenReady).toHaveBeenCalled());
  // Another app is in front, as the system file picker is, and the channel stays closed.
  native(false);
  await vi.advanceTimersByTimeAsync(60_000);
  native(true);
  await vi.advanceTimersByTimeAsync(19_000);
  expect(settled).toBe(false);
  pane.open();
  await expect(upload).resolves.toMatchObject({ name: "clip.mp4", size: 3 });
  expect(pane.sent.map((command) => command.type)).toEqual([
    "uploadStart",
    "uploadChunk",
    "uploadComplete",
  ]);

  const expired = expect(uploadAttachment(channel(), file())).rejects.toThrow(
    "Host에 연결되지 않아 파일을 올리지 못했습니다.",
  );
  await vi.advanceTimersByTimeAsync(10_000);
  native(false);
  await vi.advanceTimersByTimeAsync(60_000);
  native(true);
  await vi.advanceTimersByTimeAsync(10_000);
  await expired;
  native(false);
});

test("a step the Host rejects ends the upload without another attempt, and a cancel ends the wait", async () => {
  const pane = channel(true);
  pane.send.mockImplementation(async (command: UploadCommand) => {
    pane.sent.push(command);
    if (command.type === "uploadChunk") throw new AgentCommandRejected("attachment chunk refused");
  });
  await expect(uploadAttachment(pane, file())).rejects.toThrow("attachment chunk refused");
  expect(pane.sent.map((command) => command.type)).toEqual(["uploadStart", "uploadChunk"]);

  const controller = new AbortController();
  const cancelled = expect(
    uploadAttachment(channel(), { ...file(), signal: controller.signal }),
  ).rejects.toThrow("cancelled by user");
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error("cancelled by user"));
  await cancelled;
});
