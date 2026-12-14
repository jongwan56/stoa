import { Channel, invoke } from "@tauri-apps/api/core";

export interface ControlSocket {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(text: string): void;
  close(): void;
}

type ControlEvent = { type: "message"; text: string } | { type: "closed" };

/** A new Rust TCP/TLS connection, independent of WebKit's cached network sessions. */
export class NativeControlSocket implements ControlSocket {
  readyState = 0;
  onopen: ControlSocket["onopen"] = null;
  onmessage: ControlSocket["onmessage"] = null;
  onclose: ControlSocket["onclose"] = null;
  onerror: ControlSocket["onerror"] = null;
  private streamId: string | null = null;
  private writes = Promise.resolve();

  constructor() {
    const events = new Channel<ControlEvent>();
    events.onmessage = (event) => {
      if (this.readyState === 3) return;
      if (event.type === "closed") this.finish(false);
      else this.onmessage?.(new MessageEvent("message", { data: event.text }));
    };
    void invoke<string>("control_open", { onEvent: events }).then(
      (id) => {
        if (this.readyState === 3) {
          // The hook can time out, unmount or log out while native TLS is still opening.
          void invoke("control_close", { streamId: id }).catch(() => {});
          return;
        }
        this.streamId = id;
        this.readyState = 1;
        this.onopen?.(new Event("open"));
      },
      () => this.fail(),
    );
  }

  send(text: string) {
    if (this.readyState !== 1 || !this.streamId) throw new Error("Control socket is not open");
    const streamId = this.streamId;
    // Preserve hello -> ping ordering even when IPC calls complete asynchronously.
    this.writes = this.writes
      .then(async () => {
        if (this.readyState === 1) await invoke("control_send", { streamId, text });
      })
      .catch(() => this.fail());
  }

  close() {
    this.finish(true);
  }

  private fail() {
    if (this.readyState === 3) return;
    this.onerror?.(new Event("error"));
    this.finish(false);
  }

  private finish(clean: boolean) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.streamId) {
      void invoke("control_close", { streamId: this.streamId }).catch(() => {});
      this.streamId = null;
    }
    this.onclose?.(new CloseEvent("close", { code: clean ? 1000 : 1006, wasClean: clean }));
  }
}
