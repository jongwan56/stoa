import { setStringAsync } from "@stoa/agent-core/clipboard";
import type { ClipboardAccess, HtmlClipboard } from "@stoa/agent-core/conversation-clipboard";

/** The browser's clipboard: HTML through `ClipboardItem` where the browser has it. */
export function browserClipboard(): ClipboardAccess {
  const clipboard = globalThis.navigator?.clipboard;
  const Item = globalThis.ClipboardItem;
  let html: HtmlClipboard | null = null;
  if (Item && typeof clipboard?.write === "function") {
    html = {
      canWriteHtml: () => typeof Item.supports !== "function" || Item.supports("text/html"),
      write: (formats) => clipboard.write([new Item(formats)]),
    };
  }
  return { html, writeText: setStringAsync };
}
