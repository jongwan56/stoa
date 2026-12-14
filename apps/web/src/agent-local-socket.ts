import { openNativeAgent, type NativeAgentStream } from "./native-bridge";
import type { Transport } from "./agent-relay";

/** WebSocket-like carrier: use the restricted native bridge when available, else browser WS. */
export class LocalAgentSocket extends EventTarget implements Transport {
  readyState: 0 | 1 | 2 | 3 = 0;
  private native: NativeAgentStream | null = null;
  private browser: WebSocket | null = null;
  private queuedBytes = 0;
  private writes = Promise.resolve();
  constructor(daemonId: string, url: string) {
    super();
    void this.connect(daemonId, url);
  }
  get bufferedAmount() {
    return this.queuedBytes + (this.browser?.bufferedAmount ?? 0);
  }
  override addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    super.addEventListener(type, listener, options);
  }
  private async connect(daemonId: string, url: string) {
    try {
      const endpoint = new URL(url);
      const native = await openNativeAgent(
        daemonId,
        Number(endpoint.port),
        (text) => {
          if (this.readyState === 1)
            this.dispatchEvent(new MessageEvent("message", { data: text }));
        },
        () => this.close(),
      );
      if (this.readyState === 3) {
        await native?.close();
        return;
      }
      if (native) {
        this.native = native;
        this.opened();
        return;
      }
      const browser = new WebSocket(url);
      this.browser = browser;
      browser.addEventListener("open", () => this.opened());
      browser.addEventListener("message", (event) => {
        if (this.readyState === 1)
          this.dispatchEvent(new MessageEvent("message", { data: event.data }));
      });
      browser.addEventListener("error", () => this.close());
      browser.addEventListener("close", () => this.close());
    } catch {
      this.close();
    }
  }
  private opened() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(text: string) {
    if (this.readyState !== 1) return;
    if (this.native) {
      const bytes = new TextEncoder().encode(text).byteLength;
      if (this.queuedBytes + bytes > 8 * 1024 * 1024) {
        this.close();
        return;
      }
      this.queuedBytes += bytes;
      const native = this.native;
      this.writes = this.writes
        .then(async () => {
          if (this.readyState === 1) await native.send(text);
        })
        .catch(() => this.close())
        .finally(() => {
          this.queuedBytes -= bytes;
        });
    } else this.browser?.send(text);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.browser?.close();
    void this.native?.close().catch(() => {});
    this.dispatchEvent(new Event("close"));
  }
}
