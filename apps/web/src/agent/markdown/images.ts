import { hostImageFetch, type ImageFetch } from "@stoa/agent-core/assistant-image/file-acquisition";
import { leaseAttachment } from "@stoa/agent-core/attachment-leases";
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { createImageFetchCache } from "@stoa/agent-core/image-acquisitions";
import { resolveMarkdownPreviewImageSource } from "@stoa/agent-core/markdown-paths";
import type { AnswerSource } from "@stoa/agent-core/markdown-source";
import { keepBytes, lendPreviewUrl, returnPreviewUrl } from "@stoa/agent-core/pane-attachments";
import { paneResources } from "@stoa/agent-core/pane-resources";
import { type ResourceOptions, type ResourceState, resourceKeyId } from "@stoa/agent-core/resource";
import { resolveAssistantImageSource } from "@stoa/agent-core/utils/assistant-image-source";
import { type Accessor, computed, effect, onCleanup, untrack } from "@stoa/view";
import { markdownImageState, whenImageDecodes } from "../display/image-probe";

/**
 * An answer's images. Images on the web show from their address. Images in the workspace or kept by
 * the Host are read through the Pane's client and kept as attachments for as long as some answer
 * shows them. Each image holds its place with a blank image until it has loaded and decoded, and
 * one that cannot be read or decoded falls back to its alt text.
 */

/** Where an answer's local images are read from. */
export interface ImageContext {
  client?: Pick<StoaDaemonClient, "readFile"> | null;
  workspaceRoot?: string;
  serverId?: string;
  /** The Markdown file the text comes from, whose folder relative images are read against. */
  filePath?: string;
}

type Preview = { uri: string; attachment: KeptAttachment };

/** One image the answer shows, by the address written. */
interface Plan {
  address: string;
  /** The address it shows from without a read: a web, data or blob URL. */
  direct?: string;
  read: ImageFetch | null;
}

const previews = createImageFetchCache<Preview>({
  capacity: 500,
  lease(preview) {
    const release = leaseAttachment(preview.attachment.id);
    return () => {
      release();
      void returnPreviewUrl({ attachment: preview.attachment, url: preview.uri });
    };
  },
});

function planOf(address: string, occurrence: string, context: ImageContext): Plan {
  if (/^(https?:|data:|blob:)/i.test(address)) return { address, direct: address, read: null };
  const { client, filePath, serverId, workspaceRoot } = context;
  const local = resolveMarkdownPreviewImageSource({
    source: address,
    markdownPath: filePath ?? "",
    workspaceRoot,
  });
  return {
    address,
    read: hostImageFetch({
      source: local ? resolveAssistantImageSource({ source: local, workspaceRoot }) : null,
      host: client ? { readFile: client.readFile.bind(client), keep: keepBytes } : null,
      serverId,
      occurrenceKey: occurrence,
      unavailable: "Image unavailable",
    }),
  };
}

function loadPreview(read: ImageFetch): Promise<Preview> {
  return previews.acquire(read.key, async () => {
    const attachment = await read.load();
    return { attachment, uri: await lendPreviewUrl(attachment) };
  });
}

/**
 * Reads the cache entries `list` names, holding each while it is in the list and this scope lives.
 * An image that loaded stays loaded; one that failed tries again when a reader next starts or the
 * page returns. Entries go as soon as no answer shows them.
 */
function readAll<T>(list: Accessor<readonly ResourceOptions<T>[]>): Accessor<ResourceState<T>[]> {
  const ids = computed(() =>
    list()
      .map(({ key }) => resourceKeyId(key))
      .join("\n"),
  );
  effect(() => {
    ids();
    for (const first of untrack(list)) {
      const id = resourceKeyId(first.key);
      const current = () => untrack(list).find(({ key }) => resourceKeyId(key) === id) ?? first;
      onCleanup(paneResources.hold(current));
    }
  });
  return computed(() => list().map(({ key }) => paneResources.read<T>(key)));
}

/** Keeps the previews on screen in the cache, letting go of each once no longer shown. */
function keepShown(shown: Accessor<ReadonlyMap<string, Preview>>) {
  const leases = new Map<string, { preview: Preview; release(): void }>();
  effect(() => {
    const current = shown();
    untrack(() => {
      for (const [key, lease] of leases) {
        if (lease.preview === current.get(key)) continue;
        lease.release();
        leases.delete(key);
      }
      for (const [key, preview] of current) {
        if (leases.has(key)) continue;
        const { release } = previews.hold(key, async () => preview);
        leases.set(key, { preview, release });
      }
    });
  });
  onCleanup(() => {
    for (const lease of leases.values()) lease.release();
    leases.clear();
  });
}

let answers = 0;

const EMPTY_PLANS: readonly Plan[] = [];
const EMPTY_WRITTEN: Record<string, string> = {};
const EMPTY_PROGRESS = {
  shown: new Map<string, Preview>(),
  urls: new Map<string, string>(),
  written: new Map<string, string>(),
  pending: new Set<string>(),
  unavailable: new Set<string>(),
};

/** The answer's Markdown with its images as far as they have come, and where each was read from. */
export function answerImages(
  source: Accessor<AnswerSource>,
  context: Accessor<ImageContext>,
  unavailableText?: Accessor<string | undefined>,
) {
  const occurrence = `markdown-${++answers}`;
  const plans = computed((): readonly Plan[] => {
    const images = source().images;
    if (images.length === 0) return EMPTY_PLANS;
    const { client, workspaceRoot, filePath, serverId } = context();
    const addresses = new Set(images.map((image) => image.address));
    return Array.from(addresses, (address) =>
      planOf(address, occurrence, { client, workspaceRoot, filePath, serverId }),
    );
  });
  const reads = readAll<Preview>(() => {
    const active = plans();
    if (active.length === 0) return [];
    return active.flatMap(({ read }) =>
      read
        ? [
            {
              key: ["markdownImage", read.key],
              freshFor: Infinity,
              keepFor: 0,
              load: () => loadPreview(read),
            },
          ]
        : [],
    );
  });
  const located = computed(() => {
    const active = plans();
    if (active.length === 0) return [];
    const states = reads();
    let next = 0;
    return active.map((plan) => {
      const state = plan.read ? states[next++] : undefined;
      return { plan, state, url: state?.data?.uri ?? plan.direct };
    });
  });
  const decodes = readAll<true>(() => {
    const items = located();
    if (items.length === 0) return [];
    return items.flatMap(({ url }) =>
      url
        ? [
            {
              key: ["markdownImageDecode", occurrence, url],
              freshFor: Infinity,
              keepFor: 0,
              load: () => whenImageDecodes(url),
            },
          ]
        : [],
    );
  });

  const progress = computed(() => {
    const items = located();
    if (items.length === 0) return EMPTY_PROGRESS;
    const decoded = decodes();
    let next = 0;
    const shown = new Map<string, Preview>();
    const urls = new Map<string, string>();
    const written = new Map<string, string>();
    const pending = new Set<string>();
    const unavailable = new Set<string>();
    for (const { plan, state, url } of items) {
      const decode = url ? decoded[next++] : undefined;
      if (plan.read && state?.data) {
        shown.set(plan.read.key, state.data);
        urls.set(plan.address, state.data.uri);
        written.set(state.data.uri, plan.address);
      }
      const status = markdownImageState({
        url,
        canRead: plan.read !== null,
        readFailed: state?.status === "error",
        decodeFailed: decode?.status === "error",
        decoded: decode?.data === true,
      });
      if (status === "pending") pending.add(plan.address);
      else if (status === "unavailable") unavailable.add(plan.address);
    }
    return { shown, urls, written, pending, unavailable };
  });
  keepShown(() => progress().shown);

  return {
    markdown: computed(() => {
      const current = source();
      if (current.images.length === 0) return current.markdown();
      const { urls, pending, unavailable } = progress();
      return current.markdown({ urls, pending, unavailable, unavailableText: unavailableText?.() });
    }),
    /** The original name of a Host image whose preview shows from a blob URL. */
    fileName(url: string) {
      for (const preview of progress().shown.values()) {
        if (preview.uri === url) return preview.attachment.fileName;
      }
      return null;
    },
    /** The address each loaded image was written with, by the address it shows from. */
    writtenAddresses: computed(() => {
      const { written } = progress();
      return written.size === 0 ? EMPTY_WRITTEN : Object.fromEntries(written);
    }),
  };
}
