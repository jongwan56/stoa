import { Blob } from "node:buffer";
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { hashAgentFile } from "./agent-file-hash";

test.each([0, 1024 * 1024 + 17])(
  "hashes %i bytes without reading the entire attachment",
  async (size) => {
    const bytes = new Uint8Array(size).fill(42);
    const blob = new Blob([bytes]);
    blob.arrayBuffer = async () => {
      throw new Error("whole-file read");
    };
    expect(await hashAgentFile(blob as unknown as globalThis.Blob)).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  },
);
