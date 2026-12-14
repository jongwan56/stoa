import type { StoaDaemonClient } from "@stoa/agent-core/client";
import type { FileObservation } from "@stoa/agent-core/file-handle";
import { hostFiles } from "@stoa/agent-core/native-file-session";
import { describe, expect, test, vi } from "vitest";

const TARGET = { cwd: "/work", path: "notes.md" };
const STAMP = { size: 3, modifiedAt: "2026-11-22T00:00:00.000Z", revision: "7" };
const EDITING = { edits: true, savesBytes: true };

/** A Host client whose watch on `TARGET` starts at `initial` and reports through `report`. */
function host(initial: unknown, options: { read?: () => Promise<unknown> } = {}) {
  let report: (version: unknown) => void = () => {};
  const unsubscribe = vi.fn(async () => {});
  const readFile = vi.fn(
    options.read ??
      (async () => ({
        ...STAMP,
        path: "notes.md",
        bytes: new Uint8Array(),
        kind: "text",
        mime: "text/markdown",
      })),
  );
  const writeFile = vi.fn(async (request: unknown) => ({ status: "written", ...STAMP, request }));
  const client = {
    readFile,
    writeFile,
    subscribeFile: vi.fn(async (_target: unknown, changed: (version: unknown) => void) => {
      report = changed;
      return { initial, unsubscribe };
    }),
  } as unknown as StoaDaemonClient;
  return {
    client,
    readFile,
    writeFile,
    unsubscribe,
    report: (version: unknown) => report(version),
  };
}

describe("watching a file", () => {
  test("a Host that cannot edit files is read once instead of watched", async () => {
    const { client, readFile } = host(null);
    const session = hostFiles(client, { ...EDITING, edits: false });
    const { initial } = await session.watch(TARGET, () => {});
    expect(initial).toEqual({ status: "ready", ...STAMP, kind: "text", mimeType: "text/markdown" });
    expect(readFile).toHaveBeenCalledOnce();
    expect(client.subscribeFile).not.toHaveBeenCalled();
  });

  test("versions reported without their kind take the one the file was last known to have", async () => {
    const watch = host({ status: "ready", ...STAMP, kind: "text", mimeType: "text/plain" });
    const seen: FileObservation[] = [];
    await hostFiles(watch.client, EDITING).watch(TARGET, (version) => seen.push(version));
    watch.report({ status: "ready", ...STAMP, revision: "8" });
    expect(seen).toEqual([
      { status: "ready", ...STAMP, revision: "8", kind: "text", mimeType: "text/plain" },
    ]);
    expect(watch.readFile).not.toHaveBeenCalled();
  });

  test("a first version without its kind has the file read once to learn it", async () => {
    const watch = host({ status: "ready", ...STAMP });
    const { initial } = await hostFiles(watch.client, EDITING).watch(TARGET, () => {});
    expect(initial).toMatchObject({ status: "ready", kind: "text", mimeType: "text/markdown" });
    expect(watch.readFile).toHaveBeenCalledOnce();
  });

  test("a version whose kind is never known says so in the App's language", async () => {
    const watch = host({ status: "missing", ...TARGET });
    const seen: FileObservation[] = [];
    await hostFiles(watch.client, EDITING).watch(TARGET, (version) => seen.push(version));
    watch.report({ status: "ready", ...STAMP });
    expect(seen.at(-1)).toMatchObject({ status: "error", error: "파일 종류를 알 수 없습니다." });
  });

  test("a watch whose first version cannot be read is ended", async () => {
    const failure = new Error("EACCES");
    const watch = host({ status: "ready", ...STAMP }, { read: () => Promise.reject(failure) });
    await expect(hostFiles(watch.client, EDITING).watch(TARGET, () => {})).rejects.toBe(failure);
    expect(watch.unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("writing", () => {
  const over = { size: STAMP.size, modifiedAt: STAMP.modifiedAt, revision: STAMP.revision };
  const expected = { expectedModifiedAt: STAMP.modifiedAt, expectedRevision: STAMP.revision };

  test("text goes as it is, bytes in base64", async () => {
    const watch = host(null);
    const session = hostFiles(watch.client, EDITING);
    await session.write(TARGET, "hé", over);
    await session.write(TARGET, new Uint8Array([104, 105]), over);
    expect(watch.writeFile.mock.calls.map(([request]) => request)).toEqual([
      { ...TARGET, ...expected, content: "hé" },
      { ...TARGET, ...expected, content: "aGk=", contentEncoding: "base64" },
    ]);
  });

  test("a Host without the features refuses the writes it cannot do", async () => {
    const reading = hostFiles(host(null).client, { edits: false, savesBytes: false });
    await expect(reading.write(TARGET, "x", over)).rejects.toThrow(
      "Update the host to edit files.",
    );
    const textOnly = hostFiles(host(null).client, { edits: true, savesBytes: false });
    await expect(textOnly.write(TARGET, new Uint8Array([1]), over)).rejects.toThrow(
      "Update the host to write binary files.",
    );
  });
});
