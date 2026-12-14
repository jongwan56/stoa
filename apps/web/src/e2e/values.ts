import { type Bytes, base64url, ctx, fromBase64url, u32, utf8, uuid } from "./bytes";
import {
  deriveAesKey,
  deriveBytes,
  deriveMacKey,
  label,
  openSalted,
  sealSalted,
  signMac,
  tagLength,
} from "./crypto";

const decoder = new TextDecoder("utf-8", { fatal: true });
const valueLabel = label("value");
const valueAadLabel = label("value-aad");
const maxSealedLength = 22 * 1024 * 1024 + 64 * 1024;
const purposePattern = /^[a-z][a-zA-Z0-9.]*$/;

function valueContext(daemonId: string, generation: number, purpose: string): Bytes[] {
  if (!purposePattern.test(purpose) || generation === 0)
    throw new TypeError("Invalid sealed value");
  return [uuid(daemonId), u32(generation), utf8(purpose)];
}

export async function sealValue(
  root: CryptoKey,
  daemonId: string,
  generation: number,
  purpose: string,
  value: unknown,
): Promise<string> {
  const fields = valueContext(daemonId, generation, purpose);
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Invalid E2E JSON");
  const sealed = await sealSalted(
    (salt) => deriveAesKey(root, salt, valueLabel, ...fields),
    ctx(valueAadLabel, ...fields),
    utf8(json),
  );
  const wire = `e1.${generation}.${purpose}.${base64url(sealed)}`;
  if (wire.length > maxSealedLength) throw new RangeError("Sealed value is too large");
  return wire;
}

export async function openValue(
  root: CryptoKey,
  daemonId: string,
  generation: number,
  purpose: string,
  sealed: string,
): Promise<unknown> {
  const fields = valueContext(daemonId, generation, purpose);
  const prefix = `e1.${generation}.${purpose}.`;
  if (sealed.length > maxSealedLength || !sealed.startsWith(prefix))
    throw new TypeError("Invalid sealed value");
  const plain = await openSalted(
    (salt) => deriveAesKey(root, salt, valueLabel, ...fields),
    ctx(valueAadLabel, ...fields),
    fromBase64url(sealed.slice(prefix.length)),
  );
  return JSON.parse(decoder.decode(plain));
}

export async function sealedTag(
  root: CryptoKey,
  daemonId: string,
  generation: number,
  purpose: string,
  ...values: Bytes[]
): Promise<string> {
  const key = await deriveMacKey(root, uuid(daemonId), label("tag"), u32(generation));
  const tag = await signMac(key, ctx(utf8(purpose), ...values));
  return `t1.${generation}.${base64url(tag.subarray(0, tagLength))}`;
}

export function commitment(root: CryptoKey, daemonId: string, generation: number): Promise<Bytes> {
  return deriveBytes(root, uuid(daemonId), label("commit"), u32(generation));
}
