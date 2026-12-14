import type { MutationRequest } from "../generated/v3-mutation.schema";
import type {
  StoredMutationRequest,
  StoredPaneContent,
} from "../generated/v3-stored-mutation.schema";
import type { LayoutMutation } from "./layout-mutation-command";
import { type HostValueWriter, sealName } from "./stored-values";

type PaneCreateContent = NonNullable<Extract<LayoutMutation, { type: "tabSplitPane" }>["content"]>;

interface PanePreparation {
  newPaneId: string;
  sourcePaneId: string;
  content: Exclude<PaneCreateContent, { type: "terminal" }>;
}

const terminal: StoredPaneContent = {
  structure: { type: "terminal" },
  sealed: null,
  sessionTag: null,
  subagentTag: null,
};

export async function encodeLayoutMutation(
  { command, ...request }: MutationRequest & { command: LayoutMutation },
  loadKey: () => Promise<HostValueWriter>,
  preparePane?: (request: PanePreparation) => Promise<StoredPaneContent>,
): Promise<StoredMutationRequest> {
  async function storedContent(
    content: PaneCreateContent | undefined,
    newPaneId: string,
    sourcePaneId?: string | null,
  ) {
    if (!content || content.type === "terminal") return terminal;
    if (!sourcePaneId || !preparePane)
      throw new Error("Host preparation requires a source Pane for non-terminal content");
    return preparePane({ content, newPaneId, sourcePaneId });
  }

  if (command.type === "tabSplitPane") {
    const content = await storedContent(command.content, command.newPaneId, command.paneId);
    return { ...request, command: { ...command, content } };
  }

  const purpose =
    command.type === "workspaceCreate" ||
    command.type === "workspaceRename" ||
    command.type === "tabMoveToNewWorkspace"
      ? "workspace.name"
      : "tab.name";
  const name = await sealName(await loadKey(), purpose, command.name);
  if (command.type === "tabCreate") {
    const content = await storedContent(command.content, command.paneId, command.sourcePaneId);
    return { ...request, command: { ...command, content, name } };
  }
  return { ...request, command: { ...command, name } };
}
