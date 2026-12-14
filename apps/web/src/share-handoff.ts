import { type GuestShareKey, saveGuestSecret } from "./e2e/share-keys";
import type { ShareTarget } from "./share-route";

const CHANNEL = "stoa-share-handoff";
export const SHARE_HANDOFF_LIFETIME_MS = 60_000;

type Request = { type: "request"; shareId: string; handoffId: string };
type Reply = { type: "reply"; handoffId: string; target: ShareTarget; key: GuestShareKey };

function newId(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Publish a target from the owning tab before opening its opaque URL. */
export function shareHandoff(shareId: string, target: ShareTarget, key: GuestShareKey): string {
  const handoffId = newId();
  const expiresAt = Date.now() + SHARE_HANDOFF_LIFETIME_MS;
  const channel = new BroadcastChannel(CHANNEL);
  const close = () => {
    window.clearTimeout(timer);
    window.removeEventListener("pagehide", close);
    channel.close();
  };
  const timer = window.setTimeout(close, SHARE_HANDOFF_LIFETIME_MS);
  window.addEventListener("pagehide", close, { once: true });
  channel.onmessage = ({ data }: MessageEvent<Request>) => {
    if (
      data?.type === "request" &&
      data.handoffId === handoffId &&
      data.shareId === shareId &&
      Date.now() < expiresAt
    ) {
      channel.postMessage({ type: "reply", handoffId, target, key } satisfies Reply);
    }
  };
  return `/shares/${shareId}/open/${handoffId}`;
}

/** Resolves within this tab. The cached target is for reloads of this address only. */
export function receiveShareHandoff(
  shareId: string,
  handoffId: string,
  signal: AbortSignal,
): Promise<ShareTarget | null> {
  const key = `stoa:share-handoff:${shareId}:${handoffId}`;
  const saved = sessionStorage.getItem(key);
  if (saved !== null) return Promise.resolve(JSON.parse(saved) as ShareTarget);
  if (signal.aborted) return Promise.resolve(null);
  const channel = new BroadcastChannel(CHANNEL);
  return new Promise((resolve) => {
    const finish = (target: ShareTarget | null) => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      channel.close();
      resolve(target);
    };
    const abort = () => finish(null);
    const timer = window.setTimeout(abort, SHARE_HANDOFF_LIFETIME_MS);
    signal.addEventListener("abort", abort, { once: true });
    channel.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data?.type !== "reply" || data.handoffId !== handoffId || !data.key) return;
      saveGuestSecret(shareId, data.key.secret);
      sessionStorage.setItem(key, JSON.stringify(data.target));
      finish(data.target);
    };
    channel.postMessage({ type: "request", shareId, handoffId } satisfies Request);
  });
}
