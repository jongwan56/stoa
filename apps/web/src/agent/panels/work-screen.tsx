/**
 * A work Pane: a new agent's draft, a file, or the file explorer of a conversation's working
 * directory, in a Pane root of its own. The explorer opens with the folders down to the path it
 * was opened at; a draft opens with the attachments stored with it that this Web can draw.
 */
import { isContextAttachment } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { draftContextScope, setContextAttachments } from "@stoa/agent-core/context-attachments";
import type { ConversationController } from "@stoa/agent-core/controller";
import { setExplorerOpenFolders } from "@stoa/agent-core/explorer-preferences";
import { buildWorkspaceExplorerStateKey } from "@stoa/agent-core/file-explorer";
import type { WorkScreenTarget } from "@stoa/agent-core/services";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { FileExplorerPane } from "@/agent/files/explorer";
import { FilePane, type FilePreviewRequest } from "@/agent/files/file-pane";
import { AgentConversationPanel } from "@/agent/panels/agent-panel";
import { AgentPaneRoot } from "@/agent/shell/pane-root";
import type { Toasts } from "../shell/toast";
import { paneScope } from "./pane-context";
import { unsavedFileWrites } from "./pending-file-writes";

export type { FilePreviewRequest as WorkFilePreview } from "@/agent/files/file-pane";

/** Opens the explorer of `cwd` with every folder down to `path` open. */
function openFoldersTo(cwd: string, path: string) {
  const target = path.replaceAll("\\", "/");
  const root = cwd.replaceAll("\\", "/").replace(/\/$/, "");
  const relative = target.startsWith(`${root}/`)
    ? target.slice(root.length + 1)
    : target === root
      ? "."
      : target;
  const parts = relative.split("/").filter((part) => part && part !== ".");
  const key = buildWorkspaceExplorerStateKey({ workspaceRoot: cwd });
  if (!key) throw new Error("Workspace directory is required");
  setExplorerOpenFolders(key, (current) => [
    ...new Set([...current, ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))]),
  ]);
}

export function WorkScreen(props: {
  controller: ConversationController;
  cwd: string;
  target: Accessor<WorkScreenTarget>;
  /** The Pane is the focused Pane of its Tab, so it takes the screen's keys (find, the Pane's
   * shortcuts) while shown. A screen shown alone, such as on a share page, is focused. */
  focused?: Accessor<boolean>;
  /** The Pane's toasts, which Stoa's own actions (the header's file actions) also report in. */
  toasts: Toasts;
  closePane?(options?: { discard?: boolean }): Promise<void> | void;
  renderUnsupportedFile?: (file: Accessor<FilePreviewRequest>) => Child;
}): Child {
  const { controller, cwd } = props;
  // What the screen shows; another draft, kind or explorer path draws it afresh.
  const screen = computed(() => {
    const target = props.target();
    if (target.kind === "draft") return `draft:${target.draftId}`;
    if (target.kind === "files") return `files:${target.path ?? "."}`;
    return target.kind;
  });
  let draftOpened: string | undefined;
  return (
    <AgentPaneRoot
      controller={controller}
      target={props.target}
      workspaceDirectory={cwd}
      focused={props.focused ?? (() => true)}
      toasts={props.toasts}
    >
      {() => {
        screen();
        return untrack(() => {
          const target = props.target();
          if (target.kind === "files") {
            openFoldersTo(cwd, target.path ?? ".");
            return (
              <ExplorerScreen
                workspaceRoot={cwd}
                openFile={(path) => controller.transport?.openFile(path)}
              />
            );
          }
          if (target.kind === "file")
            return (
              <FileScreen
                workspaceRoot={cwd}
                location={() => {
                  const current = props.target();
                  return current.kind === "file" ? current : target;
                }}
                closePane={props.closePane}
                renderUnsupportedFile={props.renderUnsupportedFile}
              />
            );
          if (draftOpened !== target.draftId) {
            draftOpened = target.draftId;
            // The draft's attachments are stored with its Pane, so they can be of a kind this Web
            // does not draw or send. Those are left out; the rest of the draft opens as it was.
            setContextAttachments(
              draftContextScope(target.draftId),
              target.attachments.filter(isContextAttachment),
            );
          }
          // The original renders a draft and the agent its first prompt creates through one panel.
          return <AgentConversationPanel toasts={props.toasts} />;
        });
      }}
    </AgentPaneRoot>
  );
}

/** The file Pane with the Pane's model, address, focus and toasts. */
function FileScreen(props: {
  workspaceRoot: string;
  location: Accessor<Extract<WorkScreenTarget, { kind: "file" }>>;
  closePane?(options?: { discard?: boolean }): Promise<void> | void;
  renderUnsupportedFile?: (file: Accessor<FilePreviewRequest>) => Child;
}): Child {
  const pane = paneScope();
  return FilePane(() => ({
    workspaceRoot: props.workspaceRoot,
    location: props.location(),
    closePane: props.closePane,
    renderUnsupportedFile: props.renderUnsupportedFile,
    model: pane.model,
    toast: pane.toast,
    serverId: pane.serverId,
    workspaceId: pane.workspaceId,
    tabId: pane.tabId,
    interactive: pane.interactive(),
    openFile: pane.openFileInWorkspace,
  }));
}

/** The explorer with the Pane's model and toasts, opening files beside the Pane. */
function ExplorerScreen(props: { workspaceRoot: string; openFile(path: string): void }): Child {
  const pane = paneScope();
  return (
    <FileExplorerPane
      model={pane.model}
      toast={pane.toast}
      serverId={pane.serverId}
      workspaceRoot={props.workspaceRoot}
      onOpenFile={props.openFile}
      onOpenFileToSide={props.openFile}
    />
  );
}

/** The unsaved editor held by a work Pane, if one is open. */
export function unsavedWorkPane(paneId: string) {
  return unsavedFileWrites({
    serverId: `stoa:${paneId}`,
    workspaceId: paneId,
    tabId: paneId,
  });
}
