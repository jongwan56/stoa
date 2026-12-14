import { PROTOCOL_MAJOR } from "../generated/protocol";
import { validateServerMessage } from "../generated/protocol-validators";
import type { ServerMessage } from "../generated/v3-server-message.schema";
import { withLanguage } from "../i18n/text";
import { clientId } from "../ids";
import { ControlHeartbeat } from "../projection-sync";
import { ReconnectBackoff } from "../reconnect-backoff";

/** Registration has a device cookie before the ordinary App control connection starts. */
export function watchPairHost(daemonId: string, refresh: () => void) {
  const backoff = new ReconnectBackoff(500, 30_000);
  let finished = false;
  let socket: WebSocket | undefined;
  let heartbeat: ControlHeartbeat | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let welcome: ReturnType<typeof setTimeout> | undefined;

  function connect() {
    if (finished) return;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const current = new WebSocket(withLanguage(new URL(`${scheme}//${location.host}/ws/client`)));
    socket = current;
    welcome = setTimeout(() => current.close(), 10_000);
    heartbeat = new ControlHeartbeat(
      (nonce) => current.send(JSON.stringify({ type: "ping", nonce })),
      () => current.close(),
    );
    current.onopen = () => {
      if (finished) return;
      current.send(
        JSON.stringify({
          type: "hello",
          clientId: clientId(),
          versions: { minimum: PROTOCOL_MAJOR, maximum: PROTOCOL_MAJOR },
          resumeAfter: 0,
          capabilities: [],
        }),
      );
    };
    current.onmessage = (event) => {
      if (finished || socket !== current) return;
      try {
        const value: unknown = JSON.parse(String(event.data));
        if (!validateServerMessage(value)) return;
        const message = value as ServerMessage;
        if (message.type === "welcome") {
          if (message.protocolMajor !== PROTOCOL_MAJOR) {
            current.close();
            return;
          }
          clearTimeout(welcome);
          backoff.reset();
          heartbeat?.start();
          refresh();
        } else if (message.type === "pong") {
          heartbeat?.pong(message.nonce);
        } else if (message.type === "hostKeysChanged" && message.daemonId === daemonId) {
          refresh();
        }
      } catch {
        current.close();
      }
    };
    current.onerror = () => current.close();
    current.onclose = () => {
      if (socket !== current) return;
      clearTimeout(welcome);
      heartbeat?.stop();
      if (!finished) timer = setTimeout(connect, backoff.next());
    };
  }
  connect();
  return () => {
    finished = true;
    clearTimeout(timer);
    clearTimeout(welcome);
    heartbeat?.stop();
    socket?.close();
  };
}
