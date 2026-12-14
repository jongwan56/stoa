// RFC 9180 §4.1 and §5.1. This suite uses only base mode and one message per envelope.
import { type Bytes, concat, ctx, exactLength, u32, utf8, uuid } from "./bytes";
import { gcmOpen, gcmSeal, importAesKey, importMacKey, label, signMac, tagLength } from "./crypto";

const p256 = { name: "ECDH", namedCurve: "P-256" } as const;
const suite = concat(utf8("HPKE"), new Uint8Array([0, 0x10, 0, 1, 0, 2]));
const kemSuite = concat(utf8("KEM"), new Uint8Array([0, 0x10]));
const version = utf8("HPKE-v1");
const empty = new Uint8Array(0);
const pointLength = 65;
const hostKeyLength = 32;

export function generateDeviceKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(p256, false, ["deriveBits"]);
}

export function importDevicePublicKey(spki: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", spki, p256, true, []);
}

export function envelopeInfo(daemonId: string, generation: number, deviceId: string): Bytes {
  return ctx(label("host-key"), uuid(daemonId), u32(generation), uuid(deviceId));
}

async function extract(suiteId: Bytes, salt: Bytes, name: string, ikm: Bytes): Promise<Bytes> {
  // WebCrypto HKDF exposes Extract and Expand together. RFC 5869 Extract alone is HMAC.
  const key = await importMacKey(salt.length === 0 ? new Uint8Array(32) : salt);
  return signMac(key, concat(version, suiteId, utf8(name), ikm));
}

async function expand(
  suiteId: Bytes,
  prk: Bytes,
  name: string,
  info: Bytes,
  length: 12 | 32,
): Promise<Bytes> {
  // All outputs in this suite fit in HKDF-SHA256's first block.
  const key = await importMacKey(prk);
  const block = await signMac(
    key,
    concat(new Uint8Array([0, length]), version, suiteId, utf8(name), info, new Uint8Array([1])),
  );
  return block.subarray(0, length);
}

async function keySchedule(
  peerPublic: CryptoKey,
  privateKey: CryptoKey,
  enc: Bytes,
  recipientPoint: Bytes,
  info: Bytes,
): Promise<{ key: CryptoKey; nonce: Bytes }> {
  const dh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: peerPublic }, privateKey, 256),
  );
  const eaePrk = await extract(kemSuite, empty, "eae_prk", dh);
  const sharedSecret = await expand(
    kemSuite,
    eaePrk,
    "shared_secret",
    concat(enc, recipientPoint),
    32,
  );
  const [pskIdHash, infoHash, secret] = await Promise.all([
    extract(suite, empty, "psk_id_hash", empty),
    extract(suite, empty, "info_hash", info),
    extract(suite, sharedSecret, "secret", empty),
  ]);
  const context = concat(new Uint8Array([0]), pskIdHash, infoHash);
  const [keyBytes, nonce] = await Promise.all([
    expand(suite, secret, "key", context, 32),
    expand(suite, secret, "base_nonce", context, 12),
  ]);
  return { key: await importAesKey(keyBytes), nonce };
}

export async function hpkeSeal(
  recipient: CryptoKey,
  info: Bytes,
  aad: Bytes,
  plaintext: Bytes,
): Promise<Bytes> {
  const ephemeral = await generateDeviceKey();
  const enc = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", recipient));
  const { key, nonce } = await keySchedule(recipient, ephemeral.privateKey, enc, point, info);
  return concat(enc, await gcmSeal(key, nonce, aad, plaintext));
}

export async function hpkeOpen(
  recipient: CryptoKeyPair,
  info: Bytes,
  aad: Bytes,
  envelope: Bytes,
): Promise<Bytes> {
  if (envelope.length < pointLength + tagLength || envelope[0] !== 4) {
    throw new TypeError("Invalid HPKE envelope");
  }
  const enc = envelope.subarray(0, pointLength);
  const ephemeral = await crypto.subtle.importKey("raw", enc, p256, false, []);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", recipient.publicKey));
  const { key, nonce } = await keySchedule(ephemeral, recipient.privateKey, enc, point, info);
  return gcmOpen(key, nonce, aad, envelope.subarray(pointLength));
}

export function sealEnvelope(recipient: CryptoKey, info: Bytes, key: Bytes): Promise<Bytes> {
  return hpkeSeal(recipient, info, empty, exactLength(key, hostKeyLength));
}

export function openEnvelope(
  recipient: CryptoKeyPair,
  info: Bytes,
  envelope: Bytes,
): Promise<Bytes> {
  return hpkeOpen(
    recipient,
    info,
    empty,
    exactLength(envelope, pointLength + hostKeyLength + tagLength),
  );
}
