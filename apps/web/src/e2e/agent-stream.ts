import { text } from "../i18n/text";
import { type RelayAdmissionCode, relayAdmissionCodes } from "../terminal-protocol";
import { base64url, exactLength, fromBase64url, utf8 } from "./bytes";
import { randomSalt } from "./crypto";
import { agentAad, type StreamKeyRef, streamKey, streamOpener, streamSealer } from "./stream";
import { openValue } from "./values";

type Key = { keyRef: StreamKeyRef; root: CryptoKey; invalidate?: () => void };
export type AgentKeySource = () => Promise<Key>;

type Envelope = {
  type: string;
  paneId: string;
  attachmentId?: string;
  operationId?: string;
  sequence?: number;
  hostSalt?: string;
  sealed?: string;
  code?: RelayAdmissionCode;
};

const decoder = new TextDecoder("utf-8", { fatal: true });

export function agentStream(
  paneId: string,
  attachmentId: string,
  load: AgentKeySource,
  write: (text: string) => void,
  receive: (event: Envelope) => void,
  fail: () => void,
) {
  let key: Key | undefined;
  let clientSalt: Uint8Array<ArrayBuffer> | undefined;
  let stream:
    | {
        seal: ReturnType<typeof streamSealer>;
        open: ReturnType<typeof streamOpener>;
      }
    | undefined;
  const awaiting: string[] = [];
  let output = Promise.resolve();
  let input = Promise.resolve();
  let closed = false;
  let offered = false;
  let attachRequest: string | undefined;

  function close() {
    closed = true;
    awaiting.length = 0;
  }
  function abort() {
    if (closed) return;
    close();
    fail();
  }

  function command(text: string) {
    output = output
      .then(async () => {
        if (closed || !stream) return;
        const payload = JSON.parse(text) as Envelope;
        const body = await stream.seal(agentAad(paneId, attachmentId, "command"), utf8(text));
        if (closed) return;
        write(
          JSON.stringify({
            type: "command",
            paneId,
            attachmentId,
            operationId: payload.operationId,
            sequence: payload.sequence === undefined ? undefined : String(payload.sequence),
            sealed: base64url(body),
          }),
        );
      })
      .catch(abort);
  }

  function send(text: string) {
    if (closed) return;
    if (stream) {
      command(text);
      return;
    }
    if (awaiting.length >= 64) {
      abort();
      return;
    }
    if (offered) {
      awaiting.push(text);
      return;
    }
    const attach = JSON.parse(text) as Envelope;
    if (attach?.type !== "attach") {
      abort();
      return;
    }
    attachRequest = text;
    offered = true;
    void load()
      .then((loaded) => {
        if (closed) return;
        key = loaded;
        clientSalt = randomSalt();
        const g = key.keyRef.kind === "host" ? key.keyRef.generation : undefined;
        write(
          JSON.stringify({
            type: "attach",
            paneId,
            attachmentId,
            clientSalt: base64url(clientSalt),
            g,
          }),
        );
      })
      .catch(abort);
  }

  function frame(text: string) {
    input = input
      .then(async () => {
        if (closed || !key || !clientSalt) return;
        const envelope = JSON.parse(text) as Envelope;
        if (
          envelope.paneId !== paneId ||
          (envelope.attachmentId && envelope.attachmentId !== attachmentId)
        )
          throw new Error("Agent stream frame addresses a different attachment");
        if (
          envelope.type === "keyed" &&
          envelope.hostSalt &&
          envelope.attachmentId === attachmentId
        ) {
          if (!attachRequest) throw new Error("Agent stream is missing its attach request");
          if (stream) throw new Error("Agent stream was already keyed");
          const context = {
            kind: "agent" as const,
            paneId,
            attachmentId,
            clientSalt,
            hostSalt: exactLength(fromBase64url(envelope.hostSalt), 16),
            keyRef: key.keyRef,
          };
          const [up, down] = await Promise.all([
            streamKey(key.root, context, "up"),
            streamKey(key.root, context, "down"),
          ]);
          if (closed) return;
          stream = { seal: streamSealer(up), open: streamOpener(down) };
          command(attachRequest);
          for (const request of awaiting.splice(0)) command(request);
          return;
        }
        if (
          !stream &&
          envelope.type === "error" &&
          envelope.attachmentId === attachmentId &&
          envelope.code &&
          Object.values(relayAdmissionCodes).includes(envelope.code) &&
          Object.keys(envelope).length === 4
        ) {
          // Transport diagnostics are generated locally; the wire has no text.
          const error = { ...envelope, message: admissionMessage(envelope.code) };
          receive(error);
          if (envelope.code === "key_generation_stale" || envelope.code === "key_rotating") {
            key.invalidate?.();
            abort();
          }
          return;
        }
        if (!stream || !envelope.sealed) throw new Error("Agent relay event must be sealed");
        let decoded: unknown;
        if (envelope.attachmentId) {
          decoded = JSON.parse(
            decoder.decode(
              await stream.open(
                agentAad(paneId, attachmentId, envelope.type),
                fromBase64url(envelope.sealed),
              ),
            ),
          );
        } else if (key.keyRef.kind === "host") {
          decoded = await openValue(
            key.root,
            key.keyRef.daemonId,
            key.keyRef.generation,
            `runtime.${envelope.type}`,
            envelope.sealed,
          );
        } else {
          throw new Error("Share key cannot open Host-global event");
        }
        const event = decoded as Envelope;
        if (
          event.type !== envelope.type ||
          event.paneId !== paneId ||
          (event.attachmentId != null && event.attachmentId !== attachmentId)
        )
          throw new Error("Agent stream headers do not match the sealed event");
        if (event.type === "streamClosed") abort();
        else if (!closed) receive(event);
      })
      .catch(abort);
  }

  return { send, frame, close };
}

function admissionMessage(code: RelayAdmissionCode): string {
  switch (code) {
    case "key_generation_stale":
      return text("keys.admission.stale");
    case "key_rotating":
      return text("keys.admission.rotating");
    case "keys_missing":
      return text("keys.admission.missing");
    default:
      return text("keys.admission.unreachable");
  }
}
