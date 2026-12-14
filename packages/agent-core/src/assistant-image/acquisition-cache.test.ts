import { leaseAttachment, leasedAttachmentIds } from "@stoa/agent-core/attachment-leases";
import {
  createImageFetchCache,
  hostImageAttachmentId,
  hostImageFetchKey,
  imageOccurrenceKey,
} from "@stoa/agent-core/image-acquisitions";
import { expect, test, vi } from "vitest";

/** The fetch key and kept id of `report.png` as an answer of `agentId` shows it. */
function shownIn(agentId: string, itemId: string, serverId = "local") {
  const occurrenceKey = imageOccurrenceKey({ agentId, itemId });
  const where = { serverId, occurrenceKey };
  return {
    key: hostImageFetchKey({ ...where, cwd: "/project", path: "report.png" }),
    id: hostImageAttachmentId({
      ...where,
      path: "/project/report.png",
      mimeType: "image/png",
      size: 400,
      byteLength: 400,
      modifiedAt: "2026-05-01T16:20:00Z",
    }),
  };
}

test("an image keeps its key and id across remounts, and differs by message, agent and Host", () => {
  const original = shownIn("review", "answer");
  expect(shownIn("review", "answer")).toEqual(original);
  const elsewhere = [
    shownIn("review", "follow-up"),
    shownIn("build", "answer"),
    shownIn("review", "answer", "remote"),
  ];
  for (const other of elsewhere) {
    expect(other.key).not.toBe(original.key);
    expect(other.id).not.toBe(original.id);
  }
});

test("readers that ask at once share a load; after it fails the next ask loads again", async () => {
  const cache = createImageFetchCache<string>({ capacity: 2 });
  const failure = new Error("Host disconnected");
  const load = vi.fn(async () => "kept preview").mockRejectedValueOnce(failure);

  const together = [cache.acquire("screenshot", load), cache.acquire("screenshot", load)];
  expect(together[0]).toBe(together[1]);
  await expect(together[0]).rejects.toBe(failure);
  await expect(cache.acquire("screenshot", load)).resolves.toBe("kept preview");
  expect(load).toHaveBeenCalledTimes(2);
});

test("a cached image is served without loading, and the least recently used leaves first", async () => {
  const cache = createImageFetchCache<{ name: string }>({ capacity: 2 });
  const one = await cache.acquire("one", async () => ({ name: "one" }));
  await cache.acquire("two", async () => ({ name: "two" }));

  const unreachable = vi.fn(() => Promise.reject(new Error("Offline")));
  await expect(cache.acquire("one", unreachable)).resolves.toBe(one);
  expect(unreachable).not.toHaveBeenCalled();

  await cache.acquire("three", async () => ({ name: "three" }));
  expect(cache.peek("two")).toBeUndefined();
  expect(cache.peek("one")).toBe(one);
  expect(cache.size()).toBe(2);
});

test("a held image stays past capacity and is let go only once its last holder releases it", async () => {
  const letGo: string[] = [];
  const cache = createImageFetchCache<string>({
    capacity: 1,
    lease: (name) => () => letGo.push(name),
  });
  const pane = cache.hold("a", async () => "a");
  const mirror = cache.hold("a", async () => "a");
  await pane.promise;
  const other = cache.hold("b", async () => "b");
  await other.promise;

  pane.release();
  pane.release();
  expect(cache.size()).toBe(2);
  expect(letGo).toEqual([]);
  mirror.release();
  expect(cache.size()).toBe(1);
  expect(letGo).toEqual(["a"]);

  other.release();
  await cache.acquire("c", async () => "c");
  expect(letGo).toEqual(["a", "b"]);
});

test("every image a Pane shows is spared by a sweep, even beyond the cache's capacity", async () => {
  const cache = createImageFetchCache<string>({ capacity: 1, lease: leaseAttachment });
  const shown = ["diagram-first", "diagram-revised"];
  const holds = shown.map((id) => cache.hold(id, async () => id));
  try {
    await Promise.all(holds.map((hold) => hold.promise));
    expect(leasedAttachmentIds()).toEqual(new Set(shown));
    holds[0]?.release();
    expect(leasedAttachmentIds()).toEqual(new Set(shown.slice(1)));
  } finally {
    for (const hold of holds) hold.release();
    await cache.acquire("gone", () => Promise.reject(new Error("gone"))).catch(() => {});
  }
  expect(leasedAttachmentIds().size).toBe(0);
});
