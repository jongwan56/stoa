import { previewAttachmentId } from "@stoa/agent-core/attachment-source";

export interface ImageFetchCache<T> {
  acquire(key: string, load: () => Promise<T>): Promise<T>;
  hold(
    key: string,
    load: () => Promise<T>,
  ): {
    promise: Promise<T>;
    value?: T;
    release(): void;
  };
  peek(key: string): T | undefined;
  size(): number;
}

export function imageOccurrenceKey({ agentId, itemId }: { agentId: string; itemId: string }) {
  return JSON.stringify([agentId, itemId]);
}

export function hostImageAttachmentId({
  serverId,
  occurrenceKey,
  ...file
}: {
  serverId?: string;
  occurrenceKey: string;
  mimeType: string;
  path: string;
  size: number;
  modifiedAt?: string | null;
  byteLength: number;
}): string {
  return previewAttachmentId({
    ...file,
    revision: JSON.stringify([serverId ?? null, occurrenceKey]),
  });
}

export function hostImageFetchKey({
  serverId,
  occurrenceKey,
  cwd,
  path,
}: {
  serverId?: string;
  occurrenceKey: string;
  cwd: string;
  path: string;
}): string {
  return JSON.stringify(["file", serverId ?? null, occurrenceKey, cwd, path]);
}

interface Entry<T> {
  promise: Promise<T>;
  readers: number;
  resource?: { value: T; dispose?: () => void };
}

export function createImageFetchCache<T>({
  capacity,
  lease,
}: {
  capacity: number;
  lease?(value: T): () => void;
}): ImageFetchCache<T> {
  if (!Number.isInteger(capacity) || capacity < 1)
    throw new RangeError("Image cache capacity must be a positive integer");

  const cache = new Map<string, Entry<T>>();
  function touch(key: string, entry: Entry<T>) {
    cache.delete(key);
    cache.set(key, entry);
  }

  function discard(key: string, entry: Entry<T>) {
    if (cache.get(key) !== entry) return;
    cache.delete(key);
    entry.resource?.dispose?.();
  }

  function compact() {
    if (cache.size <= capacity) return;
    for (const [key, entry] of cache) {
      if (!entry.readers) discard(key, entry);
      if (cache.size <= capacity) return;
    }
  }

  function obtain(key: string, load: () => Promise<T>, retained: boolean): Entry<T> {
    const found = cache.get(key);
    if (found) {
      touch(key, found);
      if (retained) found.readers++;
      return found;
    }

    const entry: Entry<T> = { promise: Promise.resolve().then(load), readers: retained ? 1 : 0 };
    cache.set(key, entry);
    compact();
    void entry.promise
      .then(
        (value) => {
          const dispose = lease?.(value);
          if (cache.get(key) === entry) entry.resource = { value, dispose };
          else dispose?.();
        },
        () => discard(key, entry),
      )
      .catch(() => discard(key, entry));
    return entry;
  }

  return {
    acquire: (key, load) => obtain(key, load, false).promise,
    hold(key, load) {
      const entry = obtain(key, load, true);
      let holds = true;
      return {
        promise: entry.promise,
        ...(entry.resource ? { value: entry.resource.value } : {}),
        release() {
          if (!holds) return;
          holds = false;
          entry.readers--;
          compact();
        },
      };
    },
    peek(key) {
      const entry = cache.get(key);
      if (!entry?.resource) return undefined;
      touch(key, entry);
      return entry.resource.value;
    },
    size: () => cache.size,
  };
}
