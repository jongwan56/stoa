// Verified siblings (docs/architecture/e2e.md#verified-siblings): two of a person's devices that
// confirmed each other's public keys with an Add a device link's secret, and the deliveries each
// seals for the other with a key only the two can derive.
import { type Bytes, base64url, concat, ctx, exactLength, fromBase64url, uuid } from "./bytes";
import {
  deriveAesKey,
  deriveMacKey,
  importRootKey,
  label,
  randomSalt,
  saltLength,
  signMac,
  verifyMac,
} from "./crypto";
import { importDevicePublicKey } from "./hpke";
import { sealRing } from "./identity";

const empty = new Uint8Array();

/** The HMAC key an Add a device link's secret gives both ends for confirming each other. */
export function siblingKey(secret: CryptoKey): Promise<CryptoKey> {
  return deriveMacKey(secret, empty, label("pair/sibling"));
}

/** A device public key (SubjectPublicKeyInfo, base64url) as the point `ctx` carries. */
export async function devicePoint(encryptionKey: string): Promise<Bytes> {
  const key = await importDevicePublicKey(fromBase64url(encryptionKey));
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

/** The link's creator and the device that opened it, as the confirmation binds them. */
export interface SiblingLinkTranscript {
  link: string;
  creator: string;
  creatorKey: string;
  joiner: string;
  joinerKey: string;
}

async function linkTranscript(transcript: SiblingLinkTranscript): Promise<Bytes> {
  return ctx(
    label("pair/sibling"),
    exactLength(fromBase64url(transcript.link), 16),
    uuid(transcript.creator),
    uuid(transcript.joiner),
    await devicePoint(transcript.creatorKey),
    await devicePoint(transcript.joinerKey),
  );
}

export async function siblingLinkMac(
  key: CryptoKey,
  transcript: SiblingLinkTranscript,
): Promise<string> {
  return base64url(await signMac(key, await linkTranscript(transcript)));
}

export async function verifySiblingLinkMac(
  key: CryptoKey,
  transcript: SiblingLinkTranscript,
  mac: string,
): Promise<boolean> {
  return verifyMac(key, exactLength(fromBase64url(mac), 32), await linkTranscript(transcript));
}

/** The key of one delivery from `from` to `to`: only their two private keys can derive it. */
async function siblingRingKey(
  own: CryptoKey,
  siblingKey: string,
  salt: Bytes,
  from: string,
  to: string,
): Promise<CryptoKey> {
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: await importDevicePublicKey(fromBase64url(siblingKey)) },
      own,
      256,
    ),
  );
  return deriveAesKey(
    await importRootKey(shared),
    salt,
    label("sibling/ring"),
    uuid(from),
    uuid(to),
  );
}

/** Seals `ring` from this device (`from`) for the sibling `to`, in a key of its own. */
export async function sealSiblingRing(
  own: CryptoKey,
  sibling: { deviceId: string; encryptionKey: string },
  from: string,
  ring: unknown,
): Promise<string> {
  const salt = randomSalt();
  const key = await siblingRingKey(own, sibling.encryptionKey, salt, from, sibling.deviceId);
  return base64url(concat(salt, await sealRing(key, ring)));
}

/** The ring key and sealed ring of a delivery from the sibling `from` to this device (`to`). */
export async function siblingRing(
  own: CryptoKey,
  sibling: { deviceId: string; encryptionKey: string },
  to: string,
  body: string,
): Promise<{ ringKey: CryptoKey; sealed: string }> {
  const bytes = fromBase64url(body);
  if (bytes.length <= saltLength) throw new Error("Invalid sibling delivery");
  const ringKey = await siblingRingKey(
    own,
    sibling.encryptionKey,
    bytes.subarray(0, saltLength),
    sibling.deviceId,
    to,
  );
  return { ringKey, sealed: base64url(bytes.subarray(saltLength)) };
}
