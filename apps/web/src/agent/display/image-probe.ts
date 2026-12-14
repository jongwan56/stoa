import type { Size } from "@stoa/agent-core/media-transform";

/**
 * The natural size of the image at `uri`, once it has loaded. An image that loads without a size of
 * its own (an SVG without one) takes `fallback`, or fails without it.
 */
export function naturalImageSize(
  uri: string,
  create = () => new Image(),
  fallback?: Size,
): Promise<Size> {
  const image = create();
  const size = new Promise<Size>((settle, fail) => {
    image.onload = () => {
      const { naturalWidth: width, naturalHeight: height } = image;
      if (width > 0 && height > 0) settle({ width, height });
      else if (fallback) settle(fallback);
      else fail(new Error("The image has no size of its own"));
    };
    image.onerror = () => fail(new Error("Image failed to load"));
  });
  image.src = uri;
  return size;
}

/** Settles once a Markdown image has loaded with a size, and fails otherwise. */
export async function whenImageDecodes(
  uri: string,
  create?: () => HTMLImageElement,
): Promise<true> {
  await naturalImageSize(uri, create);
  return true;
}

/**
 * Where a Markdown image stands: unavailable when reading or decoding it failed, or when it can
 * neither be read from the Host nor has an address; ready once decoded; pending until then.
 */
export function markdownImageState(image: {
  canRead: boolean;
  url: string | undefined;
  readFailed: boolean;
  decodeFailed: boolean;
  decoded: boolean;
}): "pending" | "ready" | "unavailable" {
  const unreachable = !image.canRead && image.url === undefined;
  if (image.readFailed || image.decodeFailed || unreachable) return "unavailable";
  if (image.decoded) return "ready";
  return "pending";
}
