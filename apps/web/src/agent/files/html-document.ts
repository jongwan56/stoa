import { bytesToBase64 } from "@stoa/agent-core/attachment-bytes";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { withPreviewCsp } from "@stoa/agent-core/preview-content";
import { type DefaultTreeAdapterTypes, parse, serialize } from "parse5";
import { parse as parseCss } from "postcss";
import cssValue from "postcss-value-parser";

type Element = DefaultTreeAdapterTypes.Element;
type AssetKind = "style" | "script" | "image";
const MAX_ASSETS = 32;
const MAX_ASSET_BYTES = 512 * 1024;
const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;
const DECODER = new TextDecoder();
const IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

/** Relative URL paths can walk inside the HTML file's directory. The Host checks symlinks too. */
function assetPath(reference: string, from: string): string | null {
  const raw = reference.trim().split(/[?#]/, 1)[0];
  if (!raw || /^[/\\~]/.test(raw)) return null;
  const components = from ? from.split("/").slice(0, -1) : [];
  for (const encoded of raw.split("/")) {
    let component: string;
    try {
      component = decodeURIComponent(encoded);
    } catch {
      return null;
    }
    if (
      /[/:\\]/.test(component) ||
      component.startsWith("~") ||
      [...component].some((character) => character.charCodeAt(0) < 32)
    )
      return null;
    if (component === "..") {
      if (components.pop() === undefined) return null;
    } else if (component && component !== ".") {
      components.push(component);
    }
  }
  return components.join("/") || null;
}

function dataUrl(mime: string, bytes: Uint8Array) {
  return `data:${mime};base64,${bytesToBase64(bytes.slice().buffer)}`;
}

function* elements(root: DefaultTreeAdapterTypes.Node): Generator<Element> {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if ("tagName" in node) yield node;
    if ("childNodes" in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--) {
        const child = node.childNodes[index];
        if (child) pending.push(child);
      }
  }
}

export async function buildHtmlDocument(
  source: string,
  directory: string,
  client: Pick<StoaDaemonClient, "readFile">,
  target: "srcdoc" | "native",
): Promise<{ html: string; omitted: boolean }> {
  if (source.length > MAX_DOCUMENT_BYTES)
    throw new Error("HTML document exceeds preview size limit");
  let remaining = MAX_DOCUMENT_BYTES - source.length;
  let omitted = false;
  function embed(mime: string, bytes: Uint8Array) {
    const size = 4 * Math.ceil(bytes.length / 3) + mime.length + 16;
    if (size > remaining) {
      omitted = true;
      return null;
    }
    remaining -= size;
    return dataUrl(mime, bytes);
  }
  const files = new Map<string, ReturnType<StoaDaemonClient["readFile"]>>();
  const read = (path: string) => {
    let result = files.get(path);
    if (!result && files.size < MAX_ASSETS) {
      result = client.readFile(directory, path, MAX_ASSET_BYTES);
      files.set(path, result);
    }
    return result;
  };
  async function rewriteValue(value: string, from: string) {
    const parsed = cssValue(value);
    const replacements: Promise<void>[] = [];
    parsed.walk((node) => {
      if (node.type !== "function" || node.value.toLowerCase() !== "url") return;
      const value = node.nodes[0];
      if (value?.type === "string" || value?.type === "word") {
        replacements.push(
          asset(value.value, from, "image").then((url) => {
            if (url) node.nodes = [{ ...value, type: "string", quote: '"', value: url }];
          }),
        );
      }
      return false;
    });
    await Promise.all(replacements);
    return parsed.toString();
  }
  async function rewriteCss(css: string, from: string) {
    const sheet = parseCss(css);
    const replacements: Promise<void>[] = [];
    sheet.walkDecls((rule) => {
      if (!/url\(/i.test(rule.value)) return;
      replacements.push(
        rewriteValue(rule.value, from).then((value) => {
          rule.value = value;
        }),
      );
    });
    await Promise.all(replacements);
    return sheet.toString();
  }
  async function asset(reference: string, from: string, kind: AssetKind): Promise<string | null> {
    const path = assetPath(reference, from);
    if (!path) return null;
    if (kind === "style" && !/\.css$/i.test(path)) return null;
    if (kind === "script" && !/\.m?js$/i.test(path)) return null;
    if (kind === "image" && !/\.(?:png|jpe?g|gif|webp|svg)$/i.test(path)) return null;
    if (remaining <= 0) {
      omitted = true;
      return null;
    }
    try {
      const file = await read(path);
      if (file && file.bytes.length <= MAX_ASSET_BYTES) {
        if (kind === "image" && file.kind === "image" && IMAGE_MIMES.has(file.mime))
          return embed(file.mime, file.bytes);
        if (kind === "script" && file.kind === "text") return embed("text/javascript", file.bytes);
        if (kind === "style" && file.kind === "text") {
          const css = await rewriteCss(DECODER.decode(file.bytes), path);
          if (css.length <= MAX_DOCUMENT_BYTES)
            return embed("text/css", new TextEncoder().encode(css));
        }
      }
    } catch {
      // A stale or missing resource must not prevent the HTML document from opening.
    }
    omitted = true;
    return null;
  }

  const document = parse(source);
  for (const element of elements(document)) {
    const find = (name: string) => element.attrs.find((attribute) => attribute.name === name);
    if (target === "srcdoc" && element.tagName === "a") {
      const href = find("href");
      if (href?.value.startsWith("#")) href.value = `about:srcdoc${href.value}`;
    }
    const rule = find("style");
    if (rule) rule.value = await rewriteValue(rule.value, "");
    if (element.tagName === "style") {
      for (const child of element.childNodes) {
        if ("value" in child) {
          try {
            child.value = (await rewriteCss(child.value, "")).replace(/<\/style/gi, "<\\/style");
          } catch {
            omitted = true;
          }
        }
      }
    }
    const stylesheet =
      element.tagName === "link" &&
      find("rel")?.value.toLowerCase().split(/\s+/).includes("stylesheet");
    const kind = stylesheet
      ? "style"
      : element.tagName === "script"
        ? "script"
        : element.tagName === "img"
          ? "image"
          : null;
    if (!kind) continue;
    const attribute = find(stylesheet ? "href" : "src");
    if (!attribute) continue;
    const url = await asset(attribute.value, "", kind);
    if (url) attribute.value = url;
  }
  const bundled = serialize(document);
  if (bundled.length > MAX_DOCUMENT_BYTES) return { html: withPreviewCsp(source), omitted: true };
  return { html: withPreviewCsp(bundled), omitted };
}
