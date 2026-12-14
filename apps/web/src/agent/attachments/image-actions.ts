import { fileNameOfPath } from "@stoa/agent-core/attachment-source";
import { clickDownload } from "@/host-files";
import { nativeEnvironment, saveAndroidImage, watchDesktopDownload } from "@/native-bridge";

/** Pasteboards accept PNG. Copy at the image's natural size, regardless of the viewer's zoom. */
export async function copyImage(image: HTMLImageElement) {
  if (!navigator.clipboard?.write || !globalThis.ClipboardItem) throw new Error();
  const png = new Promise<Blob>((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    context.drawImage(image, 0, 0);
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error())), "image/png");
  });
  // WebKit requires the clipboard write itself to start in the click; its data may arrive later.
  void png.catch(() => {});
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

function nameFromAddress(address: string) {
  const url = new URL(address, window.location.href);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const segment = fileNameOfPath(url.pathname);
  try {
    return segment && fileNameOfPath(decodeURIComponent(segment));
  } catch {
    return segment;
  }
}

function imageFileName(mimeType: string) {
  const subtype = mimeType.split("/")[1]?.split(/[+;]/, 1)[0] ?? "";
  const extension = subtype === "jpeg" ? "jpg" : subtype.replace(/[^a-z0-9]/g, "");
  return extension ? `image.${extension}` : "image";
}

/** Saves the original bytes, using the native app to handle downloads where needed. */
export async function downloadImage(
  address: string,
  originalName?: string | null,
): Promise<"saved" | "started"> {
  const [response, environment] = await Promise.all([
    // biome-ignore lint/style/noRestrictedGlobals: image bytes, often a blob: URL; a failure shows no Server words.
    fetch(address),
    nativeEnvironment().catch(() => null),
  ]);
  if (!response.ok) throw new Error();
  const blob = await response.blob();
  if (!blob.type.startsWith("image/") || !blob.size) throw new Error();
  const fileName = originalName ?? nameFromAddress(address) ?? imageFileName(blob.type);
  if (environment?.platform === "android") {
    await saveAndroidImage(blob, fileName);
    return "saved";
  }
  const url = URL.createObjectURL(blob);
  if (environment?.platform === "macos") {
    try {
      const { finished } = await watchDesktopDownload(url, 60_000);
      clickDownload(url, fileName);
      if (!(await finished)) throw new Error();
      return "saved";
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  try {
    clickDownload(url, fileName);
    return "started";
  } finally {
    // Let the browser claim the object URL after the synthetic anchor click.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
