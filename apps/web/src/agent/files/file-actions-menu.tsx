import { text } from "@stoa/agent-core/i18n/text";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import type { Child } from "@stoa/view";
import type { Icon } from "@/ui/icon";
import {
  ArrowRightToLine,
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  FilePlus,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Pencil,
  Trash2,
} from "@/ui/icons";
import { MenuItem, MenuSeparator } from "../overlays/menu";

/**
 * What the explorer's menu offers for a file, a folder, or the workspace's empty area (a folder):
 * each action it can take there. An action left out is not offered.
 */
export interface FileActions {
  kind: "file" | "directory";
  /** The editor a folder opens in, and the file manager an entry is shown in, by name. */
  editorName?: string;
  fileManagerName?: string;
  newFile?(): void;
  newFolder?(): void;
  collapseFolder?(): void;
  openInEditor?(): void;
  openToSide?(): void;
  copyPath?(): void;
  copyRelativePath?(): void;
  reveal?(): void;
  download?(): void;
  rename?(): void;
  duplicate?(): void;
  remove?(): void;
}

type Action = Exclude<keyof FileActions, "kind" | "editorName" | "fileManagerName">;

interface Offer {
  action: Action;
  /** Its words under `workspace.fileActions`. */
  words: string;
  glyph: Icon;
  /** Offered for this kind only. */
  only?: FileActions["kind"];
  /** Offered only once this tool is named, which its words then name. */
  tool?: "editorName" | "fileManagerName";
}

/** The menu's groups, divided by lines: making, opening, referring, managing, deleting. */
const GROUPS: readonly (readonly Offer[])[] = [
  [
    { action: "newFile", words: "newFile", glyph: FilePlus },
    { action: "newFolder", words: "newFolder", glyph: FolderPlus },
  ],
  [
    { action: "collapseFolder", words: "collapseFolder", glyph: FolderMinus },
    {
      action: "openInEditor",
      words: "openIn",
      glyph: ExternalLink,
      only: "directory",
      tool: "editorName",
    },
    { action: "openToSide", words: "openToSide", glyph: ArrowRightToLine, only: "file" },
  ],
  [
    { action: "copyPath", words: "copyPath", glyph: Copy },
    { action: "copyRelativePath", words: "copyRelativePath", glyph: Copy },
    { action: "reveal", words: "revealIn", glyph: FolderOpen, tool: "fileManagerName" },
    { action: "download", words: "download", glyph: Download, only: "file" },
  ],
  [
    { action: "rename", words: "rename", glyph: Pencil },
    { action: "duplicate", words: "duplicate", glyph: CopyPlus },
  ],
  [{ action: "remove", words: "delete", glyph: Trash2 }],
];

function offered(actions: FileActions, offer: Offer): (() => void) | undefined {
  if (offer.only && offer.only !== actions.kind) return undefined;
  if (offer.tool && !actions[offer.tool]) return undefined;
  return actions[offer.action];
}

/** Whether the menu would offer anything for `actions`. */
export function hasFileActions(actions: FileActions): boolean {
  return GROUPS.some((group) => group.some((offer) => offered(actions, offer)));
}

/** The menu's items for `actions`: each group's actions with a muted glyph, groups divided. */
export function FileActionItems(props: { actions: FileActions }): Child {
  const items: Child[] = [];
  for (const group of GROUPS) {
    const shown = group.flatMap((offer) => {
      const run = offered(props.actions, offer);
      return run ? [{ offer, run }] : [];
    });
    if (shown.length === 0) continue;
    if (items.length > 0) items.push(<MenuSeparator />);
    for (const { offer, run } of shown) {
      const Glyph = offer.glyph;
      const tool = offer.tool && props.actions[offer.tool];
      items.push(
        <MenuItem
          onSelect={run}
          destructive={offer.action === "remove"}
          leading={<Glyph size={ICON_SIZE.sm} color="currentColor" class="text-muted-foreground" />}
        >
          {text(`workspace.fileActions.${offer.words}`, tool ? { target: tool } : {})}
        </MenuItem>,
      );
    }
  }
  return items;
}
