import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { mediaQuery } from "@/ui/media";
import {
  ContextMenu,
  ContextMenuTrigger,
  type ContextMenuTriggerProps,
  DropdownMenuContent,
} from "@/ui/menu";
import { shortcutEnvironment } from "../app-shortcuts";
import { launchableAgents } from "../host-agents";
import { coarsePointer } from "../touch-input";
import { CommandItems } from "../workspace-shell/item-command-menu";
import {
  newPaneCommands,
  type PaneCreateTarget,
  recentAgentChoice,
} from "../workspace-shell/item-commands";

export function paneCreateMenuHint() {
  if (shortcutEnvironment().desktop || mediaQuery("(pointer: fine)")()) {
    return text("panes.split.otherKinds");
  }
}

/** Offers the other new-Pane choices on a secondary click of a Pane creation action. */
export function PaneCreateContextMenu(props: {
  children: ContextMenuTriggerProps["children"];
  /** The Host whose Agents the new Pane can run. */
  daemonId: MaybeAccessor<string>;
  nativeBrowser?: MaybeAccessor<boolean>;
  disabled?: MaybeAccessor<boolean>;
  onSelect: (target: PaneCreateTarget) => void;
}): Child {
  const agents = launchableAgents(() => read(props.daemonId));
  return (
    <ContextMenu>
      <ContextMenuTrigger disabled={props.disabled}>{props.children}</ContextMenuTrigger>
      <DropdownMenuContent class="w-auto min-w-48">
        <CommandItems
          itemClass="min-h-9"
          commands={() =>
            newPaneCommands(
              {
                agents: agents(),
                nativeBrowser: read(props.nativeBrowser) ?? false,
                coarsePointer: coarsePointer(),
              },
              recentAgentChoice(),
              props.onSelect,
            )
          }
        />
      </DropdownMenuContent>
    </ContextMenu>
  );
}
