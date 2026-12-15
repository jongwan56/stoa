import {
  type LinkScope,
  linkedFile,
  linkKind,
  type PaneLinks,
} from "@stoa/agent-core/document-links";
import type { WebLinkTarget } from "@stoa/agent-core/external-link";
import { downloadHostFile } from "@stoa/agent-core/file-download";
import { hostFileRead } from "@stoa/agent-core/host-file-location";
import { localFileManagerName } from "@stoa/agent-core/local-files";
import { headingLine } from "@stoa/agent-core/markdown-parser";
import { openPaneSource } from "@stoa/agent-core/navigation";
import { type InlinePathTarget, parseAssistantFileLink } from "@stoa/agent-core/path-links";
import { type DocumentLink, linkDestination } from "@stoa/agent-core/path-resolution";
import { getServices } from "@stoa/agent-core/services";
import { confirmDialog } from "@stoa/agent-core/utils/confirm-dialog";
import { text } from "@/i18n/text";
import {
  AppLinkMenuItems,
  CopyLinkMenuItem,
  type FileLinkActions,
  FileLinkMenuItems,
  MailLinkMenuItems,
  WebLinkMenuItems,
} from "../../components/link-menu";
import { paneFileManager, webLinkChoice } from "../../host-preview";
import { inNativeShell, openHostFile } from "../../native-bridge";
import { unviewableFile } from "../files/unviewable-files";
import type { LinkView } from "./document";

/**
 * How a link of a Pane's document draws and what its context menu offers, read reactively:
 * - a web link chooses where it opens on devices with browser Panes and leaves browsers their own
 *   menu elsewhere;
 * - a mail address is written to or copied in the installed apps, and left to a browser's menu;
 * - a Host file or folder opens in Stoa, a page also as source, on its own computer in its apps,
 *   and copies its path;
 * - a blocked address draws as text that copies its address.
 */
export function linkView(
  links: PaneLinks,
  link: DocumentLink,
  press: (target?: WebLinkTarget) => void,
): LinkView {
  const found = linkKind(links, link);
  switch (found.kind) {
    case "web":
      return {
        inert: false,
        menu: webLinkChoice()
          ? () => <WebLinkMenuItems address={() => found.url} open={press} />
          : null,
      };
    case "app": {
      const path = /^vscode(?:-insiders)?:\/\/file(\/[^?#]+)/i.exec(found.url)?.[1];
      const hostFile =
        path && parseAssistantFileLink(path.replace(/^\/([a-z]:\/)/i, "$1"), { decodeHref: true });
      return {
        inert: false,
        controlled: true,
        menu: () => (
          <AppLinkMenuItems
            address={() => found.url}
            open={() => press()}
            openHost={
              hostFile && links.scope().openFile
                ? () => links.scope().openFile?.(hostFile, true)
                : undefined
            }
          />
        ),
      };
    }
    case "mail":
      return {
        inert: false,
        menu: inNativeShell()
          ? () => <MailLinkMenuItems address={() => found.url} open={() => press()} />
          : null,
      };
    case "file": {
      const fileManager = fileManagerFor(links.scope().serverId);
      const actions = fileActions(links, link, found.guess, fileManager);
      return { inert: false, menu: () => <FileLinkMenuItems actions={actions} /> };
    }
    case "none":
      return {
        inert: true,
        blocked: /^[a-z][a-z0-9+.-]+:/i.test(link.address),
        menu: () => <CopyLinkMenuItem address={() => link.address} />,
      };
  }
}

/** The file manager of the computer the Pane `serverId`'s Host runs on, when this device is that
 * computer: an Agent Pane's Host is known by its daemon, a file Pane's by its own report. */
function fileManagerFor(serverId: string | undefined): string | null {
  return paneFileManager(serverId) ?? (serverId ? localFileManagerName(serverId) : null) ?? null;
}

/** A page Stoa shows as one when its link names no line. */
const isPage = (target: InlinePathTarget) => /\.html?$/i.test(target.path) && !target.lineStart;

type FileAction = (target: InlinePathTarget, scope: LinkScope) => unknown;

/** Runs `act` on the file a link leads to: at once when the link names it, once the Host finds it
 * when the link only names a file there (`linkedFile` reports a missing one itself). The Pane
 * reports what `act` fails with. */
function withFile(links: PaneLinks, link: DocumentLink, act: FileAction) {
  const report = (reason: unknown) => {
    const { serverId } = links.scope();
    // A document outside any Pane has nowhere to report it.
    if (!serverId) throw reason;
    getServices(serverId).notify(reason);
  };
  const run = (target: InlinePathTarget) => {
    try {
      void Promise.resolve(act(target, links.scope())).catch(report);
    } catch (reason) {
      report(reason);
    }
  };
  return () => {
    const destination = linkDestination(link, links.scope());
    if (destination?.kind === "file") return run(destination.target);
    void linkedFile(links, link).then((target) => target && run(target), report);
  };
}

/** An authored path is exact. Resolve a heading only on a press, never during hover. */
async function openInPane(link: DocumentLink, target: InlinePathTarget, scope: LinkScope) {
  const fragment = link.address.split("#")[1];
  const exact = link.origin !== "text" || /^\.{1,2}[\\/]/.test(target.raw);
  if (
    !target.lineStart &&
    fragment &&
    /\.(?:md|markdown|mdown)$/i.test(target.path) &&
    scope.client?.readFile
  ) {
    const location = hostFileRead(target.path, scope.workspaceRoot);
    if (!location) throw new Error(text("message.fileLinks.sourceUnavailable"));
    const file = await scope.client.readFile(location.cwd, location.path);
    const lineStart = headingLine(new TextDecoder().decode(file.bytes), fragment);
    if (lineStart) return scope.openFile?.({ ...target, lineStart }, true);
    scope.toast?.show(text("message.fileLinks.missingHeading"), { tone: "error" });
  }
  scope.openFile?.(target, exact);
}

/** Opens a Host file in this computer's app for it, or shows it in the file manager. */
async function openOnThisComputer(target: InlinePathTarget, scope: LinkScope, reveal: boolean) {
  const done = await openHostFile({ cwd: scope.workspaceRoot, path: target.path, reveal });
  if (done === "revealed" && !reveal) scope.toast?.show(text("common.files.executableRevealed"));
}

/**
 * Follows a pressed link to a Host file or folder. One Stoa has no view for, such as a video, asks
 * first, instead of a file Pane with nothing to show: on the Host's own computer whether to open it
 * in its app, elsewhere whether to download it. Everything else opens in a Pane.
 */
export function openFileLink(links: PaneLinks, link: DocumentLink) {
  withFile(links, link, async (target, scope) => {
    const { serverId, workspaceRoot = "", toast } = scope;
    // A page outside an Agent Pane, such as a share, has its own file opening.
    if (!unviewableFile(target.path) || !serverId || !toast) return openInPane(link, target, scope);
    const name = target.path.split(/[\\/]/).at(-1) ?? target.path;
    const local = fileManagerFor(serverId) !== null;
    const sure = await confirmDialog({
      title: text("message.fileLinks.unviewableTitle"),
      message: local
        ? text("message.fileLinks.openInDefaultAppQuestion", { name })
        : text("message.fileLinks.downloadQuestion", { name }),
      confirmLabel: local
        ? text("message.fileLinks.openInDefaultApp")
        : text("message.fileLinks.download"),
    });
    if (!sure) return;
    if (local) await openOnThisComputer(target, scope, false);
    else downloadHostFile({ serverId, workspaceRoot, path: target.path }, toast);
  })();
}

function fileActions(
  links: PaneLinks,
  link: DocumentLink,
  guess: InlinePathTarget,
  fileManager: string | null,
): FileLinkActions {
  return {
    open: withFile(links, link, (target, scope) => openInPane(link, target, scope)),
    openSource: isPage(guess)
      ? withFile(links, link, (target, scope) => {
          if (!scope.serverId) throw new Error(text("message.fileLinks.sourceUnavailable"));
          openPaneSource(scope.serverId, target.path);
        })
      : undefined,
    local: fileManager
      ? {
          fileManager,
          open: withFile(links, link, (target, scope) => openOnThisComputer(target, scope, false)),
          reveal: withFile(links, link, (target, scope) => openOnThisComputer(target, scope, true)),
        }
      : undefined,
    copyPath: withFile(links, link, (target) => navigator.clipboard.writeText(target.path)),
  };
}
