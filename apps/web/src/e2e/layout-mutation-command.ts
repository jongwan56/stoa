import type { MutationCommand } from "../generated/v3-mutation.schema";

const layoutMutationTypes = [
  "workspaceCreate",
  "workspaceRename",
  "tabCreate",
  "tabRename",
  "tabMovePaneToNewTab",
  "tabMoveToNewWorkspace",
  "tabSplitPane",
] as const;

export type LayoutMutation = Extract<
  MutationCommand,
  { type: (typeof layoutMutationTypes)[number] }
>;

export function isLayoutMutation(command: MutationCommand): command is LayoutMutation {
  return layoutMutationTypes.some((type) => type === command.type);
}
