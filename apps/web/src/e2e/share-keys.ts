import { ApiError, api } from "../api";
import type { PaneShareCreateRequest } from "../generated/v3-http-api.schema";
import { rememberShareHost } from "../host-operations";
import { base64url, exactLength, fromBase64url, uuid } from "./bytes";
import { deriveBytes, importRootKey, label } from "./crypto";
import { activeRoot, isPermanentRegistrationFailure } from "./enrollment";
import { DeviceChanged, keyStore, type ShareIssuance } from "./key-store";
import { shareKey } from "./stream";
import { sealValue } from "./values";
import { text } from "../i18n/text";

const lifetime = { hour: 3_600, day: 86_400, week: 604_800, month: 2_592_000 } as const;
type RequestedShare = Pick<PaneShareCreateRequest, "mode" | "lifetime">;

export interface GuestShareKey {
  secret: string;
  keyShareId: string;
}

/** A share link whose fragment does not hold its secret, as when it was cut short. */
export const incompleteShareMessage = text("keys.share.incomplete");

export function takeShareSecret(): string | undefined {
  const fragment = window.location.hash.slice(1);
  if (window.location.hash)
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  try {
    return base64url(exactLength(fromBase64url(fragment), 32));
  } catch {
    return undefined;
  }
}

export function readGuestSecret(shareId: string): string | undefined {
  return sessionStorage.getItem(`stoa.share.secret/${shareId}`) ?? undefined;
}

export function saveGuestSecret(shareId: string, secret: string) {
  sessionStorage.setItem(`stoa.share.secret/${shareId}`, secret);
}

export async function loadGuestKey({ keyShareId, secret }: GuestShareKey) {
  return {
    keyRef: { kind: "share" as const, keyShareId },
    root: await shareKey(await importRootKey(fromBase64url(secret)), keyShareId),
  };
}

export async function issueShare(daemonId: string, paneId: string, requested: RequestedShare) {
  let token = await keyStore.checkpoint();
  const { device } = await api.authStatus();
  if (!device || device.id !== token.device) throw new DeviceChanged();
  const candidate: ShareIssuance = {
    daemonId,
    issue: {
      ...requested,
      intentId: crypto.randomUUID(),
      issueProof: base64url(crypto.getRandomValues(new Uint8Array(32))),
    },
    seed: await importRootKey(crypto.getRandomValues(new Uint8Array(32))),
    expiresAt: Date.now() + lifetime[requested.lifetime] * 1000,
  };
  const reservation = await keyStore.reserveShareIssuance(token, device.id, paneId, candidate);
  let work = reservation.work;
  token = reservation.token;
  const prior = reservation.superseded;
  if (prior && prior.expiresAt > Date.now()) {
    // A superseded draft has no displayed link and its Server record expires normally.
    rememberShareHost(prior.issue.intentId, prior.daemonId);
    try {
      await api.revokePaneShare(prior.issue.intentId);
    } catch {}
  }
  try {
    const receipt = work.receipt ?? (await api.storePaneShare(paneId, work.issue));
    if (
      receipt.share.id !== work.issue.intentId ||
      Date.parse(receipt.share.expiresAt) <= Date.now()
    )
      throw new ApiError(text("keys.share.expired"), 410);
    const secret = await deriveBytes(work.seed, new Uint8Array(), label("share/link"));
    const root = await importRootKey(secret);
    if (!work.delivery) {
      const active = await activeRoot(device.id, daemonId);
      const raw = await deriveBytes(root, uuid(receipt.share.id), label("share"));
      const sealed = await sealValue(active.key, daemonId, active.g, "rpc.shareKey", {
        keyShareId: receipt.share.id,
        key: base64url(raw),
      });
      work = { ...work, receipt, delivery: { intentId: crypto.randomUUID(), sealed } };
      token = await keyStore.putShareIssuance(token, device.id, paneId, work);
    }
    if (!work.delivery) throw new Error(text("keys.share.keyFailed"));
    try {
      await api.sendHostDelivery(daemonId, work.delivery, device.id);
    } catch (error) {
      if (error instanceof ApiError && error.code === "key_generation_stale")
        token = await keyStore.putShareIssuance(token, device.id, paneId, {
          ...work,
          delivery: undefined,
        });
      throw error;
    }
    rememberShareHost(receipt.share.id, daemonId);
    const url = new URL(receipt.url);
    url.hash = base64url(secret);
    return {
      ...receipt,
      url: url.toString(),
      presented: async () => {
        const token = await keyStore.checkpoint();
        const current = (await api.authStatus()).device;
        if (current?.id === device.id)
          await keyStore.removeShareIssuance(token, device.id, paneId, work.issue.intentId);
      },
    };
  } catch (error) {
    if (isPermanentRegistrationFailure(error))
      await keyStore.removeShareIssuance(token, device.id, paneId, work.issue.intentId);
    throw error;
  }
}
