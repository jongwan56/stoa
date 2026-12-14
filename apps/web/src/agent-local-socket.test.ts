// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { LocalAgentSocket } from "./agent-local-socket";
import { openNativeAgent } from "./native-bridge";
vi.mock("./native-bridge", () => ({ openNativeAgent: vi.fn() }));
const native = vi.mocked(openNativeAgent);
const sockets: LocalAgentSocket[] = [];
afterEach(() => {
  for (const s of sockets) s.close();
  sockets.length = 0;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
const create = () => {
  const s = new LocalAgentSocket("daemon", "ws://127.0.0.1:57325/agents");
  sockets.push(s);
  return s;
};
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test("carries auth and Agent data over native IPC in order without a WebView socket", async () => {
  const stream = { send: vi.fn(async (_text: string) => {}), close: vi.fn(async () => {}) };
  native.mockResolvedValue(stream);
  const browser = vi.fn();
  vi.stubGlobal("WebSocket", browser);
  const socket = create();
  const open = vi.fn();
  const message = vi.fn();
  socket.addEventListener("open", open);
  socket.addEventListener("message", message);
  await settle();
  expect(open).toHaveBeenCalledTimes(1);
  expect(browser).not.toHaveBeenCalled();
  socket.send("auth");
  socket.send("attach");
  expect(socket.bufferedAmount).toBe(10);
  await settle();
  expect(stream.send.mock.calls.map((x) => x[0])).toEqual(["auth", "attach"]);
  await vi.waitFor(() => expect(socket.bufferedAmount).toBe(0));
  native.mock.calls[0]?.[2]("snapshot");
  expect(message).toHaveBeenCalledTimes(1);
  socket.close();
  await settle();
  expect(stream.close).toHaveBeenCalledTimes(1);
});

test("closes a native open that completes after its owner has gone away", async () => {
  let finish!: (stream: {
    send: (text: string) => Promise<void>;
    close: () => Promise<void>;
  }) => void;
  native.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const socket = create();
  socket.close();
  const close = vi.fn(async () => {});
  finish({ send: async () => {}, close });
  await settle();
  expect(close).toHaveBeenCalledTimes(1);
  expect(socket.readyState).toBe(3);
});

test("uses browser loopback only when there is no compatible native bridge", async () => {
  native.mockResolvedValue(null);
  let browser: EventTarget | undefined;
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      readyState = 0;
      bufferedAmount = 0;
      constructor(readonly url: string) {
        super();
        browser = this;
      }
      send() {}
      close() {
        this.dispatchEvent(new Event("close"));
      }
    },
  );
  const socket = create();
  await settle();
  browser?.dispatchEvent(new Event("open"));
  expect(socket.readyState).toBe(1);
  browser?.dispatchEvent(new Event("error"));
  expect(socket.readyState).toBe(3);
});
