import { root, signal } from "@stoa/view/reactive";
import { afterEach, expect, test, vi } from "vitest";
import { attachmentPreview } from "./attachment-preview";
import type { KeptAttachment } from "./types";

interface Answer {
  resolve(url: string): void;
  reject(error: Error): void;
}

const store = vi.hoisted(() => ({
  leased: [] as string[],
  released: [] as string[],
  answers: new Map<string, Answer>(),
}));

vi.mock("@stoa/agent-core/pane-attachments", () => ({
  lendPreviewUrl: (file: KeptAttachment) => {
    const answer = new Promise<string>((resolve, reject) =>
      store.answers.set(file.id, { resolve, reject }),
    );
    return answer.then((url) => {
      store.leased.push(url);
      return url;
    });
  },
  returnPreviewUrl: async ({ url }: { url: string }) => {
    store.released.push(url);
  },
}));

afterEach(() => {
  store.leased.length = 0;
  store.released.length = 0;
  store.answers.clear();
});

const kept = (id: string, storageKey = id): KeptAttachment => ({
  id,
  storageType: "web-indexeddb",
  storageKey,
  mimeType: "image/png",
  createdAt: 0,
});

const answer = async (id: string, url: string) => {
  store.answers.get(id)?.resolve(url);
  await vi.waitFor(() => expect(store.leased).toContain(url));
};

test("a preview loads, shows its address, and gives it back when its scope ends", async () => {
  const { preview, dispose } = root((dispose) => ({
    preview: attachmentPreview(() => kept("chart")),
    dispose,
  }));
  expect(preview()).toEqual({ status: "loading" });
  await answer("chart", "blob:chart");
  expect(preview()).toEqual({ status: "ready", url: "blob:chart" });
  dispose();
  await vi.waitFor(() => expect(store.released).toEqual(["blob:chart"]));
});

test("another attachment starts over and releases the address shown before", async () => {
  const file = signal(kept("first"));
  const preview = root(() => attachmentPreview(file));
  await answer("first", "blob:first");
  // A new record for the same bytes changes nothing.
  file.set(kept("first"));
  expect(preview()).toEqual({ status: "ready", url: "blob:first" });
  file.set(kept("second"));
  expect(preview()).toEqual({ status: "loading" });
  await vi.waitFor(() => expect(store.released).toEqual(["blob:first"]));
  await answer("second", "blob:second");
  expect(preview()).toEqual({ status: "ready", url: "blob:second" });
});

test("an address that arrives after the preview went is given back at once", async () => {
  const dispose = root((dispose) => {
    attachmentPreview(() => kept("late"));
    return dispose;
  });
  dispose();
  await answer("late", "blob:late");
  await vi.waitFor(() => expect(store.released).toEqual(["blob:late"]));
});

test("a store that cannot show the attachment fails the preview", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const preview = root(() => attachmentPreview(() => kept("gone")));
  store.answers.get("gone")?.reject(new Error("no such attachment"));
  await vi.waitFor(() => expect(preview()).toEqual({ status: "failed" }));
});
