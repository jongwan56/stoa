// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";
import { NativeControlSocket } from "./control-socket";

const { invoke, channels } = vi.hoisted(() => ({
  invoke: vi.fn(),
  channels: [] as { onmessage: (event: unknown) => void }[],
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  Channel: class {
    onmessage = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));
beforeEach(() => {
  channels.length = 0;
  invoke.mockReset().mockResolvedValue(undefined);
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("native carrier preserves message order, receives frames and closes its stream", async () => {
  invoke.mockImplementation(async (command) => (command === "control_open" ? "stream" : undefined));
  const socket = new NativeControlSocket();
  const messages: string[] = [];
  socket.onopen = () => {
    socket.send("hello");
    socket.send("ping");
  };
  socket.onmessage = (event) => messages.push(event.data);
  await flush();
  expect(
    invoke.mock.calls
      .filter(([command]) => command === "control_send")
      .map(([, args]) => args.text),
  ).toEqual(["hello", "ping"]);
  channels[0]?.onmessage({ type: "message", text: "welcome" });
  expect(messages).toEqual(["welcome"]);
  socket.close();
  channels[0]?.onmessage({ type: "message", text: "stale" });
  expect(messages).toEqual(["welcome"]);
  expect(invoke).toHaveBeenCalledWith("control_close", { streamId: "stream" });
});

test("disposing a pending open closes its eventual native connection without firing open", async () => {
  let resolveOpening: (id: string) => void = () => {};
  const opening = new Promise<string>((resolve) => {
    resolveOpening = resolve;
  });
  invoke.mockImplementation((command) =>
    command === "control_open" ? opening : Promise.resolve(),
  );
  const socket = new NativeControlSocket();
  socket.onopen = vi.fn();
  socket.close();
  resolveOpening("late");
  await flush();
  expect(socket.onopen).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("control_close", { streamId: "late" });
});

test("IPC send failure closes the carrier and reports an error without unhandled rejection", async () => {
  invoke.mockImplementation(async (command) => {
    if (command === "control_open") return "stream";
    if (command === "control_send") throw new Error("connection gone");
  });
  const socket = new NativeControlSocket();
  socket.onerror = vi.fn();
  await flush();
  socket.send("ping");
  await flush();
  expect(socket.onerror).toHaveBeenCalledOnce();
  expect(socket.readyState).toBe(3);
  expect(invoke).toHaveBeenCalledWith("control_close", { streamId: "stream" });
});
