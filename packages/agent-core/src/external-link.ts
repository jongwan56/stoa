/** Where a web link opens: a browser Pane beside its Pane, or the system browser. */
export type WebLinkTarget = "pane" | "external";

/** Context for an external link pressed inside an Agent or work Pane. */
export interface ExternalUrlContext {
  /** The Pane connection (`stoa:<paneId>`) where the link was pressed, when known. */
  serverId?: string;
  /** Where the person chose to open the link; the device's setting decides when absent. */
  target?: WebLinkTarget;
}

/** Opens an http or https link outside the Agent Pane: the Desktop and Android apps hand it to the
 * system or a browser Pane, a browser opens a tab. The Web app sets it before a Pane renders. */
export type ExternalUrlOpener = (url: string, context?: ExternalUrlContext) => Promise<void>;

let opener: ExternalUrlOpener | null = null;

export function setExternalUrlOpener(value: ExternalUrlOpener) {
  opener = value;
}

export async function openExternalUrl(url: string, context?: ExternalUrlContext): Promise<void> {
  if (!opener) throw new Error("The Web app has not set how to open external links");
  await opener(url, context);
}
