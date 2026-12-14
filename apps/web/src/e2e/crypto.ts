import { type Bytes, concat, ctx, exactLength, utf8 } from "./bytes";

export const zeroNonce = new Uint8Array(12);
export const tagLength = 16;
export const saltLength = 16;
const hkdfAlgorithm = "HKDF";
const hmacAlgorithm = { name: "HMAC", hash: "SHA-256" } as const;
const aesAlgorithm = { name: "AES-GCM", length: 256 } as const;

export function label(name: string): Bytes {
  return utf8(`stoa/e2e/v2/${name}`);
}

export function randomSalt(): Bytes {
  return crypto.getRandomValues(new Uint8Array(saltLength));
}

export function importRootKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", exactLength(raw, 32), hkdfAlgorithm, false, [
    "deriveBits",
    "deriveKey",
  ]);
}

function hkdf(salt: Bytes, context: Bytes[]) {
  return { name: hkdfAlgorithm, hash: "SHA-256", salt, info: ctx(...context) };
}

export async function deriveBytes(
  root: CryptoKey,
  salt: Bytes,
  ...context: Bytes[]
): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.deriveBits(hkdf(salt, context), root, 256));
}

export function deriveAesKey(
  root: CryptoKey,
  salt: Bytes,
  ...context: Bytes[]
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(hkdf(salt, context), root, aesAlgorithm, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function deriveMacKey(
  root: CryptoKey,
  salt: Bytes,
  ...context: Bytes[]
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    hkdf(salt, context),
    root,
    { ...hmacAlgorithm, length: 256 },
    false,
    ["sign", "verify"],
  );
}

export function importAesKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", exactLength(raw, 32), aesAlgorithm, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function importMacKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, hmacAlgorithm, false, ["sign", "verify"]);
}

export async function signMac(key: CryptoKey, data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign(hmacAlgorithm, key, data));
}

export function verifyMac(key: CryptoKey, signature: Bytes, data: Bytes): Promise<boolean> {
  return crypto.subtle.verify(hmacAlgorithm, key, signature, data);
}

export async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function gcmSeal(
  key: CryptoKey,
  iv: Bytes,
  aad: Bytes,
  plaintext: Bytes,
): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, plaintext),
  );
}

export async function gcmOpen(
  key: CryptoKey,
  iv: Bytes,
  aad: Bytes,
  ciphertext: Bytes,
): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ciphertext),
  );
}

export async function sealSalted(
  derive: (salt: Bytes) => Promise<CryptoKey>,
  aad: Bytes,
  plaintext: Bytes,
): Promise<Bytes> {
  const salt = randomSalt();
  return concat(salt, await gcmSeal(await derive(salt), zeroNonce, aad, plaintext));
}

export async function openSalted(
  derive: (salt: Bytes) => Promise<CryptoKey>,
  aad: Bytes,
  sealed: Bytes,
): Promise<Bytes> {
  if (sealed.byteLength < saltLength + tagLength) throw new TypeError("Truncated sealed value");
  return gcmOpen(
    await derive(sealed.subarray(0, saltLength)),
    zeroNonce,
    aad,
    sealed.subarray(saltLength),
  );
}
