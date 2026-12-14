import { type Bytes, concat, ctx, exactLength, u32, u64, utf8, uuid } from "./bytes";
import {
  deriveAesKey,
  deriveBytes,
  deriveMacKey,
  gcmOpen,
  gcmSeal,
  label,
  sha256,
  signMac,
  verifyMac,
  zeroNonce,
} from "./crypto";

const empty = new Uint8Array();
const ringLabel = label("pair/ring");
const p256 = { name: "ECDSA", namedCurve: "P-256" } as const;

export function importIdentity(spki: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", spki, p256, true, ["verify"]);
}

export function generationStatement(
  daemonId: string,
  generation: number,
  removalRevision: bigint,
  previousActive: number,
  commitment: Bytes,
): Bytes {
  return ctx(
    label("generation"),
    uuid(daemonId),
    u32(generation),
    u64(removalRevision),
    u32(previousActive),
    exactLength(commitment, 32),
  );
}

export function verifyGeneration(
  identity: CryptoKey,
  statement: Bytes,
  signature: Bytes,
): Promise<boolean> {
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    identity,
    exactLength(signature, 64),
    statement,
  );
}

export function redeemProof(secret: CryptoKey): Promise<Bytes> {
  return deriveBytes(secret, empty, label("pair/redeem"));
}

export function confirmKey(secret: CryptoKey): Promise<CryptoKey> {
  return deriveMacKey(secret, empty, label("pair/confirm"));
}

export function ringKey(secret: CryptoKey): Promise<CryptoKey> {
  return deriveAesKey(secret, empty, ringLabel);
}

export function sealRing(key: CryptoKey, ring: unknown): Promise<Bytes> {
  const json = JSON.stringify(ring);
  if (json === undefined) throw new TypeError("Invalid ring JSON");
  return gcmSeal(key, zeroNonce, ctx(ringLabel), utf8(json));
}

export async function openRing(key: CryptoKey, ring: Bytes): Promise<unknown> {
  const decoded = await gcmOpen(key, zeroNonce, ctx(ringLabel), ring);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
}

export interface PairTranscript {
  inviteId: string;
  daemonId: string;
  deviceId: string;
  devicePoint: Bytes;
  deviceNonce: Bytes;
}

export interface PairHostTranscript {
  hostNonce: Bytes;
  identityPoint: Bytes;
  generations: ReadonlyArray<{ g: number; envelope: Bytes }>;
}

function common(pair: PairTranscript): Bytes[] {
  return [
    uuid(pair.inviteId),
    uuid(pair.daemonId),
    uuid(pair.deviceId),
    exactLength(pair.devicePoint, 65),
    exactLength(pair.deviceNonce, 16),
  ];
}

export function macDevice(key: CryptoKey, pair: PairTranscript): Promise<Bytes> {
  return signMac(key, ctx(label("pair/device"), ...common(pair)));
}

export function verifyDevice(key: CryptoKey, pair: PairTranscript, proof: Bytes): Promise<boolean> {
  return verifyMac(key, proof, ctx(label("pair/device"), ...common(pair)));
}

async function hostTranscript(pair: PairTranscript, host: PairHostTranscript): Promise<Bytes> {
  const hash = await sha256(
    concat(...host.generations.flatMap(({ g, envelope }) => [u32(g), envelope])),
  );
  return ctx(
    label("pair/host"),
    ...common(pair),
    exactLength(host.hostNonce, 16),
    exactLength(host.identityPoint, 65),
    hash,
  );
}

export async function macHost(
  key: CryptoKey,
  pair: PairTranscript,
  host: PairHostTranscript,
): Promise<Bytes> {
  return signMac(key, await hostTranscript(pair, host));
}

export async function verifyHost(
  key: CryptoKey,
  pair: PairTranscript,
  host: PairHostTranscript,
  proof: Bytes,
): Promise<boolean> {
  return verifyMac(key, proof, await hostTranscript(pair, host));
}
