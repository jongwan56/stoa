import { api } from "../api";
import { type Bytes, base64url, fromBase64url, utf8 } from "./bytes";
import {
  deriveAesKey,
  deriveMacKey,
  importRootKey,
  label,
  openSalted,
  sealSalted,
  sha256,
  signMac,
} from "./crypto";
import { importDevicePublicKey, openEnvelope, sealEnvelope } from "./hpke";
import { openRing } from "./identity";
import { keyStore, type StorageCheckpoint } from "./key-store";
import { sealSiblingRing, siblingRing } from "./siblings";

export class PairRequired extends Error {
  constructor(readonly awaitingSibling = false) {
    super("Draft key unavailable");
  }
}
export class DraftKeyLost extends Error {}
export class RefreshKeys extends Error {}
const info = (id: string) => label(`personal-drafts/${id}`);
const commitmentOf = async (raw: Bytes) => base64url(await sha256(raw));
export async function draftSecret(device: string) {
  const wrapped = await keyStore.draftEnvelope(device);
  if (!wrapped) return;
  const keys = await keyStore.device(device);
  if (!keys) throw new Error("Missing draft device");
  return openEnvelope(keys.pair, info(device), fromBase64url(wrapped));
}

export async function storeDraftSecret(token: StorageCheckpoint, device: string, value: string) {
  const keys = await keyStore.device(device);
  if (!keys) throw new Error("Missing draft device");
  const wrapped = await sealEnvelope(keys.pair.publicKey, info(device), fromBase64url(value));
  return keyStore.putDraftEnvelope(token, device, base64url(wrapped));
}

const historyLabel = label("personal-drafts/history");
const derive = (root: CryptoKey) => (salt: Bytes) => deriveAesKey(root, salt, historyLabel);
async function proof(root: CryptoKey, id: string, key: string) {
  const mac = await deriveMacKey(root, new Uint8Array(), label("personal-drafts/member"));
  return base64url(await signMac(mac, utf8(JSON.stringify([id, key]))));
}

interface DraftKeys {
  root: CryptoKey;
  commitment: string;
  historical: Map<string, CryptoKey>;
}
async function enroll(
  device: string,
  raw: Bytes,
  reset = false,
  acceptOffer = true,
): Promise<DraftKeys> {
  const local = await keyStore.device(device);
  if (!local) throw new Error("Missing draft device");
  const publicKey = base64url(
    new Uint8Array(await crypto.subtle.exportKey("spki", local.pair.publicKey)),
  );
  const commitment = await commitmentOf(raw);
  const root = await importRootKey(raw);
  const request = { commitment, reset, proof: await proof(root, device, publicKey) };
  // Only keys pinned by an Add a device exchange can receive a draft secret.
  const siblings = await keyStore.siblings(device);
  const offers = await Promise.all(
    siblings.map(async (sibling) => ({
      to: sibling.deviceId,
      sealed: await sealSiblingRing(local.pair.privateKey, sibling, device, {
        personalDraft: base64url(raw),
      }),
    })),
  );
  const state = await api.draftEnrollment(device, { ...request, offers });
  if (state.orphaned) throw new DraftKeyLost();
  if (state.pair) {
    if (acceptOffer) {
      for (const offer of state.offers ?? []) {
        const sender = siblings.find((s) => s.deviceId === offer.from);
        if (!sender) continue;
        const token = await keyStore.checkpoint();
        const { ringKey, sealed } = await siblingRing(
          local.pair.privateKey,
          sender,
          device,
          offer.sealed,
        );
        const value = await openRing(ringKey, fromBase64url(sealed));
        if (
          !value ||
          typeof value !== "object" ||
          !("personalDraft" in value) ||
          typeof value.personalDraft !== "string"
        )
          throw new Error("Invalid draft key offer");
        // The Server consumes the offer on enrollment. Save the authenticated
        // candidate before the request so losing its response is recoverable.
        await storeDraftSecret(token, device, value.personalDraft);
        return enroll(device, fromBase64url(value.personalDraft), false, false);
      }
    }
    throw new PairRequired(siblings.length > 0);
  }
  // A rotated key must open the previous secret the device already holds.
  if (state.commitment !== commitment) {
    if (!state.envelope) throw new PairRequired();
    const next = await openEnvelope(local.pair, info(device), fromBase64url(state.envelope));
    if ((await commitmentOf(next)) !== state.commitment || !state.history) throw new PairRequired();
    const history = await previous(await importRootKey(next), state.history);
    if (history[commitment] !== base64url(raw)) throw new PairRequired();
    await storeDraftSecret(await keyStore.checkpoint(), device, base64url(next));
    throw new RefreshKeys();
  }
  const history = await previous(root, state.history);
  if (state.members?.length) {
    const next = crypto.getRandomValues(new Uint8Array(32));
    const nextRoot = await importRootKey(next);
    const members = [];
    for (const { id, key, proof: signature } of state.members) {
      if ((await proof(root, id, key)) !== signature) throw new PairRequired();
      const envelope = await sealEnvelope(
        await importDevicePublicKey(fromBase64url(key)),
        info(id),
        next,
      );
      members.push({ id, proof: await proof(nextRoot, id, key), envelope: base64url(envelope) });
    }
    history[commitment] = base64url(raw);
    const sealed = await sealSalted(derive(nextRoot), historyLabel, utf8(JSON.stringify(history)));
    const changed = await api.draftEnrollment(device, {
      ...request,
      rotation: { next: await commitmentOf(next), members, history: base64url(sealed) },
    });
    if (changed.commitment === (await commitmentOf(next)))
      await storeDraftSecret(await keyStore.checkpoint(), device, base64url(next));
    throw new RefreshKeys();
  }
  const historical = new Map<string, CryptoKey>();
  for (const [id, value] of Object.entries(history))
    historical.set(id, await importRootKey(fromBase64url(value)));
  return { root, commitment, historical };
}
async function previous(root: CryptoKey, history?: string): Promise<Record<string, string>> {
  if (!history) return {};
  return JSON.parse(
    new TextDecoder().decode(await openSalted(derive(root), historyLabel, fromBase64url(history))),
  );
}

async function loadDraftKeys(device: string, reset: boolean) {
  let raw = await draftSecret(device);
  if (reset || !raw) {
    const token = await keyStore.checkpoint();
    raw = await draftSecret(device);
    if (reset || !raw) {
      raw = crypto.getRandomValues(new Uint8Array(32));
      // Preserve a wrapped candidate across a lost first enrollment response.
      // Invitations may only carry a key that has passed enrollment.
      await storeDraftSecret(token, device, base64url(raw));
      if (reset) return enroll(device, raw, true);
    }
  }
  try {
    return await enroll(device, raw);
  } catch (cause) {
    if (!(cause instanceof RefreshKeys)) throw cause;
    const updated = await draftSecret(device);
    if (!updated) throw new PairRequired();
    return enroll(device, updated);
  }
}

// Several Panes can mount together before the first local key exists.
const enrolling = new Map<string, Promise<DraftKeys>>();
export function draftKeys(device: string, reset = false) {
  const pending = enrolling.get(device);
  if (pending && !reset) return pending;
  const work = loadDraftKeys(device, reset).finally(() => {
    if (enrolling.get(device) === work) enrolling.delete(device);
  });
  enrolling.set(device, work);
  return work;
}
