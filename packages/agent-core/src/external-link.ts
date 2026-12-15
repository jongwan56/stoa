/** Where a web link opens: a browser Pane beside its Pane, or the system browser. */
export type WebLinkTarget = "pane" | "external";

/** Context for an external link pressed inside an Agent or work Pane. */
export interface ExternalUrlContext {
  /** The Pane connection (`stoa:<paneId>`) where the link was pressed, when known. */
  serverId?: string;
  /** Where the person chose to open the link; the device's setting decides when absent. */
  target?: WebLinkTarget;
}

/** Opens a web, mail or device link pressed in an Agent Pane. The Web app sets it before a Pane renders. */
export type ExternalUrlOpener = (url: string, context?: ExternalUrlContext) => Promise<void>;

let opener: ExternalUrlOpener | null = null;

export function setExternalUrlOpener(value: ExternalUrlOpener) {
  opener = value;
}

export async function openExternalUrl(url: string, context?: ExternalUrlContext): Promise<void> {
  if (!opener) throw new Error("The Web app has not set how to open external links");
  await opener(url, context);
}

/** Addresses handed to a device application only after an explicit press. Keep file paths,
 * browser internals, executable protocols and Android intent payloads out of the OS opener. */
export function appAddress(value: string): URL | null {
  if (!/^[a-z][a-z0-9+.-]+:/i.test(value) || /[\r\n\t\\]|%0[ad]/i.test(value)) return null;
  if (/^(?:https?|mailto):/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    /^(?:file|smb|afp|nfs|cifs|javascript|vbscript|data|blob|about|chrome(?:-.*)?|edge|moz-extension|resource|view-source|filesystem|content|intent|android-app|shell|command|powershell|ms-.*|search(?:-ms)?|stoa|tauri|ipc|capacitor):$/i.test(
      url.protocol,
    )
  )
    return null;
  return url;
}
