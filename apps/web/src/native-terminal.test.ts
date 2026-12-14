// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  sends: [] as { frame: number[]; settle: (error?: Error) => void }[],
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  Channel: class {
    onmessage: (event: unknown) => void = () => {};
  },
  invoke: vi.fn(async (command: string, args?: { frame?: number[] }) => {
    if (command === "native_environment")
      return {
        protocolMajor: 2,
        protocolMinor: 0,
        shellVersion: "0.2.6",
        platform: "macos",
        appOrigin: window.location.origin,
        capabilities: ["terminalIpcV1"],
      };
    if (command === "terminal_open") return "stream";
    if (command === "terminal_send")
      return new Promise<void>((resolve, reject) =>
        tauri.sends.push({
          frame: args?.frame ?? [],
          settle: (error) => (error ? reject(error) : resolve()),
        }),
      );
  }),
}));

const { openNativeTerminal } = await import("./native-bridge");

async function open() {
  const stream = await openNativeTerminal(
    {
      daemonId: "00000000-0000-7000-8000-000000000001",
      paneId: "00000000-0000-7000-8000-000000000002",
      attachmentId: "00000000-0000-7000-8000-000000000003",
      attachFrame: new Uint8Array([0]).buffer,
    },
    () => {},
    () => {},
  );
  if (!stream) throw new Error("Native terminal is unavailable");
  return stream;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const frame = (byte: number) => new Uint8Array([byte]).buffer;

beforeEach(() => {
  tauri.sends = [];
});

test("native IPC sends one frame at a time in the order they were given", async () => {
  const stream = await open();
  const results = [1, 2, 3].map((byte) => stream.send(frame(byte)));
  await settled();
  expect(tauri.sends.map((send) => send.frame)).toEqual([[1]]);
  tauri.sends[0]?.settle();
  await settled();
  expect(tauri.sends.map((send) => send.frame)).toEqual([[1], [2]]);
  tauri.sends[1]?.settle();
  await settled();
  tauri.sends[2]?.settle();
  await expect(Promise.all(results)).resolves.toEqual([undefined, undefined, undefined]);
  expect(tauri.sends.map((send) => send.frame)).toEqual([[1], [2], [3]]);
});

test("after a failed native frame no later frame is sent", async () => {
  const stream = await open();
  const first = stream.send(frame(1));
  const second = stream.send(frame(2));
  await settled();
  tauri.sends[0]?.settle(new Error("terminal stream is closed"));
  await expect(first).rejects.toThrow("terminal stream is closed");
  await expect(second).rejects.toThrow("Native terminal is closed");
  await expect(stream.send(frame(3))).rejects.toThrow("Native terminal is closed");
  expect(tauri.sends).toHaveLength(1);
});
