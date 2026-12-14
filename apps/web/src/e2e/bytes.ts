export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

export function utf8(value: string): Bytes {
  return encoder.encode(value);
}

export function concat(...parts: Bytes[]): Bytes {
  const output = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export function u32(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError("Invalid u32");
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

export function u64(value: bigint): Bytes {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError("Invalid u64");
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value);
  return bytes;
}

export function uuid(value: string): Bytes {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new TypeError("Invalid UUID");
  }
  return Uint8Array.from(value.replaceAll("-", "").match(/../g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );
}

export function ctx(...parts: Bytes[]): Bytes {
  return concat(...parts.flatMap((part) => [u32(part.byteLength), part]));
}

export function base64url(bytes: Bytes): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function fromBase64url(value: string): Bytes {
  const tail = value.length % 4;
  if (tail === 1 || /[^A-Za-z0-9_-]/.test(value)) throw new TypeError("Invalid base64url");
  if (tail && base64Alphabet.indexOf(value[value.length - 1] ?? "") & (tail === 2 ? 15 : 3))
    throw new TypeError("Non-canonical base64url");
  const native = (
    Uint8Array as typeof Uint8Array & {
      fromBase64?: (value: string, options: { alphabet: "base64url" }) => Bytes;
    }
  ).fromBase64;
  if (native) return native(value, { alphabet: "base64url" });
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function exactLength(bytes: Bytes, length: number): Bytes {
  if (bytes.byteLength !== length) throw new TypeError("Invalid E2E input length");
  return bytes;
}
