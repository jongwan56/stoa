import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { encodeImagesForAgent, keepBlob } from "@stoa/agent-core/pane-attachments";
import { type Accessor, onCleanup, signal, untrack } from "@stoa/view";

/**
 * Stoa: an image the agent's provider does not take, such as a phone's HEIC photo, converted on
 * this device before it is sent, so the agent sees it and its record keeps what it saw (patch
 * 0037). The provider names the formats it takes; one that names none takes what it is given.
 */

/** The formats a converted image may take: one without transparency becomes a JPEG. */
const JPEG_QUALITY = 0.9;

export type ImageConversionState =
  | { status: "converting"; from: string }
  | { status: "converted"; from: string; to: string }
  | { status: "failed"; from: string };

/** Whether `mimeType` is an image its provider does not take. */
export function needsConversion(
  mimeType: string,
  imageMimeTypes: readonly string[] | undefined,
): boolean {
  return (
    imageMimeTypes !== undefined &&
    imageMimeTypes.length > 0 &&
    mimeType.startsWith("image/") &&
    !imageMimeTypes.includes(mimeType)
  );
}

/** HEIF's file type box: `ftyp` then a HEIC or HEIF brand. */
async function isHeif(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const box = String.fromCharCode(...head.subarray(4, 12));
  return /^ftyp(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(box);
}

interface Pixels {
  width: number;
  height: number;
  draw(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void;
}

/** The image's pixels: the browser decodes what it can (Safari decodes HEIC); HEIF it cannot
 * goes through libheif, an unmodified upstream WASM build loaded only for it. */
async function decode(blob: Blob): Promise<Pixels> {
  try {
    const bitmap = await createImageBitmap(blob);
    return {
      width: bitmap.width,
      height: bitmap.height,
      draw: (context) => {
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
      },
    };
  } catch (error) {
    if (!(await isHeif(blob))) throw error;
  }
  const module = await import("libheif-js/libheif-wasm/libheif-bundle.mjs");
  const libheif = await (module.default as () => Promise<LibHeif>)();
  const [image] = new libheif.HeifDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
  if (!image) throw new Error("The HEIF file holds no image");
  const width = image.get_width();
  const height = image.get_height();
  const data = new ImageData(width, height);
  const shown = await new Promise<ImageData | null>((resolve) => image.display(data, resolve));
  if (!shown) throw new Error("libheif could not decode the image");
  return { width, height, draw: (context) => context.putImageData(shown, 0, 0) };
}

interface LibHeif {
  HeifDecoder: new () => {
    decode(bytes: Uint8Array): Array<{
      get_width(): number;
      get_height(): number;
      display(target: ImageData, done: (shown: ImageData | null) => void): void;
    }>;
  };
}

function hasTransparency(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
): boolean {
  const { data } = context.getImageData(0, 0, width, height);
  for (let index = 3; index < data.length; index += 4) if ((data[index] ?? 255) < 255) return true;
  return false;
}

/** Converts `blob` into a format the provider takes: JPEG, or with transparency WebP (PNG if the
 * provider does not take WebP or the browser cannot write it). */
export async function convertImage(
  blob: Blob,
  imageMimeTypes: readonly string[],
): Promise<{ blob: Blob; mimeType: string }> {
  const pixels = await decode(blob);
  const canvas =
    typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(pixels.width, pixels.height)
      : Object.assign(document.createElement("canvas"), {
          width: pixels.width,
          height: pixels.height,
        });
  const context = canvas.getContext("2d") as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!context) throw new Error("This browser cannot draw the image");
  pixels.draw(context);
  const transparent = hasTransparency(context, pixels.width, pixels.height);
  const candidates = transparent ? ["image/webp", "image/png"] : ["image/jpeg", "image/png"];
  for (const type of candidates) {
    if (!imageMimeTypes.includes(type)) continue;
    const encoded = await encode(canvas, type);
    // A browser that cannot write a format writes PNG instead; the next candidate decides.
    if (encoded.type === type) return { blob: encoded, mimeType: type };
  }
  throw new Error("The agent takes no format this browser can write");
}

function encode(canvas: HTMLCanvasElement | OffscreenCanvas, type: string): Promise<Blob> {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type, quality: JPEG_QUALITY });
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("The image could not be encoded"))),
      type,
      JPEG_QUALITY,
    ),
  );
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/png": "png",
};

function convertedName(fileName: string | null | undefined, mimeType: string) {
  const extension = EXTENSIONS[mimeType] ?? "img";
  const base = (fileName ?? "image").replace(/\.[^./\\]+$/, "");
  return `${base}.${extension}`;
}

async function readBlob(attachment: KeptAttachment): Promise<Blob> {
  const [encoded] = (await encodeImagesForAgent([attachment])) ?? [];
  if (!encoded) throw new Error("The attached image could not be read");
  const binary = atob(encoded.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: attachment.mimeType });
}

/**
 * The Composer's conversions: each image its agent does not take is converted as it is attached,
 * and the converted image takes its place once done. Sending waits for them, and an image that
 * could not be converted holds the message back until the user removes it.
 */
export function imageConversions(input: {
  /** The formats the agent's provider takes, once known. */
  formats: Accessor<readonly string[] | undefined>;
  /** Puts `to` where `from` is attached; false when `from` is no longer there. */
  replaceImage(from: KeptAttachment, to: KeptAttachment): boolean;
}) {
  const states = signal<ReadonlyMap<string, ImageConversionState>>(new Map());
  const running = new Map<string, Promise<void>>();
  let live = true;
  onCleanup(() => {
    live = false;
    running.clear();
  });

  const setState = (id: string, state: ImageConversionState | null) => {
    const next = new Map(states.peek());
    if (state) next.set(id, state);
    else next.delete(id);
    states.set(next);
  };

  const convertOne = async (image: KeptAttachment, accepted: readonly string[]) => {
    try {
      const converted = await convertImage(await readBlob(image), accepted);
      const metadata = await keepBlob({
        blob: converted.blob,
        mimeType: converted.mimeType,
        fileName: convertedName(image.fileName, converted.mimeType),
      });
      if (!live) return;
      setState(image.id, null);
      if (input.replaceImage(image, metadata))
        setState(metadata.id, {
          status: "converted",
          from: image.mimeType,
          to: converted.mimeType,
        });
    } catch (error) {
      console.warn("[attachments] Failed to convert an image", { id: image.id, error });
      if (live) setState(image.id, { status: "failed", from: image.mimeType });
    } finally {
      running.delete(image.id);
    }
  };

  return {
    states: states as Accessor<ReadonlyMap<string, ImageConversionState>>,
    /** Starts converting the images of `images` the agent does not take. */
    start(images: readonly KeptAttachment[]) {
      const accepted = untrack(input.formats);
      if (!accepted) return;
      for (const image of images) {
        if (!needsConversion(image.mimeType, accepted)) continue;
        setState(image.id, { status: "converting", from: image.mimeType });
        running.set(image.id, convertOne(image, accepted));
      }
    },
    /** Waits for the conversions under way; false while an image of `attached` failed to convert. */
    async settle(attached: readonly KeptAttachment[]) {
      await Promise.all(running.values());
      return !attached.some((image) => states.peek().get(image.id)?.status === "failed");
    },
    /** Forgets the states of images no longer attached. */
    forget(attached: readonly KeptAttachment[]) {
      const kept = new Set(attached.map(({ id }) => id));
      for (const id of states.peek().keys()) if (!kept.has(id)) setState(id, null);
    },
    isConverting: (id: string) => running.has(id),
  };
}
