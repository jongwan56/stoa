import { appAddress, type WebLinkTarget } from "@stoa/agent-core/external-link";
import { parseFileProtocolUrl } from "@stoa/agent-core/path-links";
import type { Child } from "@stoa/view";
import {
  AppLinkMenuItems,
  CopyLinkMenuItem,
  FileLinkMenuItems,
  MailLinkMenuItems,
  WebLinkMenuItems,
} from "./components/link-menu";
import {
  hostFileManager,
  openHostLink,
  parseWebAddress,
  reportLinkError,
  webLinkChoice,
} from "./host-preview";
import { text } from "./i18n/text";
import { openHostFile } from "./native-bridge";

/** What a Terminal link leads to: one the Terminal found in its text is always a web address, one a
 * program wrote as a hyperlink (OSC 8) may be any address. */
type TerminalLinkKind =
  | { kind: "web" | "mail" | "app"; url: string }
  | { kind: "file"; path: string }
  | { kind: "none" };

function terminalLinkKind(uri: string): TerminalLinkKind {
  if (parseWebAddress(uri)) return { kind: "web", url: uri };
  if (/^mailto:/i.test(uri)) return { kind: "mail", url: uri };
  if (appAddress(uri)) return { kind: "app", url: uri };
  // The Host's own path; a hyperlink names the Host's computer as the address's host.
  const file = parseFileProtocolUrl(uri);
  return file ? { kind: "file", path: file.path } : { kind: "none" };
}

/** Opens a Host file of a Terminal link on this computer, the only place a Terminal opens one. */
async function openFile(daemonId: string, path: string, reveal: boolean) {
  if (!hostFileManager(daemonId)) throw new Error(text("terminal.links.remoteHostFile"));
  await openHostFile({ path, reveal });
}

/**
 * Follows a pressed Terminal link: a web page where the device's setting or `target` says, a mail
 * address in the mail app, and a Host file in this computer's app for it as a terminal on that
 * computer would. App addresses use the same confirmation as Markdown.
 */
export function openTerminalLink(
  daemonId: string,
  uri: string,
  paneId: string,
  target?: WebLinkTarget,
) {
  const found = terminalLinkKind(uri);
  switch (found.kind) {
    case "web":
    case "app":
    case "mail":
      void openHostLink(daemonId, found.url, paneId, target);
      return;
    case "file":
      void openFile(daemonId, found.path, false).catch(reportLinkError);
      return;
    case "none":
      return;
  }
}

/** The choices a Terminal's context menu adds for the link under the pointer. */
export function TerminalLinkMenuItems(props: {
  daemonId: string;
  uri: string;
  paneId: string;
}): Child {
  const { daemonId, uri, paneId } = props;
  const found = terminalLinkKind(uri);
  switch (found.kind) {
    case "web":
      return webLinkChoice() ? (
        <WebLinkMenuItems
          address={() => uri}
          open={(target) => openTerminalLink(daemonId, uri, paneId, target)}
        />
      ) : (
        <CopyLinkMenuItem address={() => uri} />
      );
    case "app":
      return (
        <AppLinkMenuItems
          address={() => uri}
          open={() => openTerminalLink(daemonId, uri, paneId)}
        />
      );
    case "mail":
      return (
        <MailLinkMenuItems
          address={() => uri}
          open={() => openTerminalLink(daemonId, uri, paneId)}
        />
      );
    case "file": {
      const fileManager = hostFileManager(daemonId);
      const open = (reveal: boolean) => () =>
        void openFile(daemonId, found.path, reveal).catch(reportLinkError);
      return (
        <FileLinkMenuItems
          actions={{
            local: fileManager ? { fileManager, open: open(false), reveal: open(true) } : undefined,
            copyPath: () => void navigator.clipboard.writeText(found.path),
          }}
        />
      );
    }
    case "none":
      return <CopyLinkMenuItem address={() => uri} />;
  }
}
