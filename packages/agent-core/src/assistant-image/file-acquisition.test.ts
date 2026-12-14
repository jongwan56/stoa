import { expect, test, vi } from "vitest";
import { type HostImageAccess, hostImageFetch } from "./file-acquisition";

const figure = {
  source: { kind: "file_rpc", cwd: "/work/checkout", path: "docs/figure.png" },
  serverId: "build-host",
  occurrenceKey: "draft-note:rendered-chart",
  unavailable: "The Host is disconnected",
} as const;

test("an image read after a reconnect keeps its key and comes from the same Host path", async () => {
  const offline = hostImageFetch({ ...figure, host: null });
  if (!offline) throw new Error("A Host file image has a fetch even without a client");
  await expect(offline.load()).rejects.toThrow(figure.unavailable);

  const png = Uint8Array.of(1, 3, 5, 7, 9);
  const readFile = vi.fn<HostImageAccess["readFile"]>(async (_cwd, path) => ({
    kind: "image",
    path,
    mime: "image/png",
    size: png.length,
    modifiedAt: "save-19",
    bytes: png,
  }));
  const keep = vi.fn<HostImageAccess["keep"]>(async ({ id, mimeType, fileName, bytes }) => ({
    id,
    mimeType,
    fileName,
    byteSize: bytes.length,
    storageType: "web-indexeddb",
    storageKey: id,
    createdAt: 197,
  }));
  const online = hostImageFetch({ ...figure, host: { readFile, keep } });

  expect(online?.key).toBe(offline.key);
  const kept = await online?.load();
  expect(kept).toMatchObject({ fileName: "figure.png", mimeType: "image/png" });
  expect(readFile).toHaveBeenCalledExactlyOnceWith(figure.source.cwd, figure.source.path);
  expect(keep).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ bytes: png, id: kept?.id }),
  );
});
