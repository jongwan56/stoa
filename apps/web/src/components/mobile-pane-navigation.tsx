import {
  type Accessor,
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { Button } from "@/ui/button";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/ui/drawer";
import { ChevronDown, Plus } from "@/ui/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/ui/menu";
import { ScrollArea } from "@/ui/scroll-area";
import type { Tab } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import { compactCwd, paneLabel, tabLabel } from "../pane-titles";
import { CommandItems, ItemMenuButton } from "../workspace-shell/item-command-menu";
import {
  commandContext,
  itemCommands,
  recentAgentChoice,
  type WorkspaceItem,
} from "../workspace-shell/item-commands";
import { type TerminalCommands, tabTreePanes } from "../workspace-tree";
import { AgentStatusIndicator } from "./agent-status-indicator";
import { IdentityLabel, identityTitles } from "./identity";
import { PaneRow } from "./workspace-tree";

export interface MobilePaneNavigationProps {
  tab: Accessor<Tab>;
  projection?: Accessor<Projection>;
  daemonId?: Accessor<string>;
  workspaceTitle: Accessor<string>;
  paneId: Accessor<string>;
  /** The Agent Pane's working directory, shown under its title; null for other Panes. */
  cwd: Accessor<string | null>;
  agentStatuses: Accessor<Projection["agentStatuses"]>;
  terminalCommands: MaybeAccessor<TerminalCommands>;
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
  onSelect: (tabId: string, paneId: string) => void;
}

/** The compact title switches between the Panes of the open Tab. */
export function MobilePaneNavigation(props: MobilePaneNavigationProps): Child {
  const { tab, paneId, agentStatuses } = props;
  const activity = mutationActivity();
  const context = commandContext();
  const titleFor = identityTitles();
  const tabFallback = tabLabel(tab);
  const tabTitle = () => titleFor(tab().id, tabFallback());
  const panes = computed(() => tabTreePanes(tab(), agentStatuses(), read(props.terminalCommands)));
  const multiple = computed(() => panes().length > 1);
  const position = () => panes().findIndex(({ pane }) => pane.id === paneId()) + 1;
  const status = () => agentStatuses()[paneId()];
  const fallback = paneLabel(() => tab().panes[paneId()] as Tab["panes"][string]);
  const currentItem = (): WorkspaceItem => ({ kind: "pane", tab: tab(), paneId: paneId() });
  const closing = (id: string) =>
    activity.pending({ type: "tabClosePane", tabId: tab().id, paneId: id });
  const newPane = computed(() => {
    const item = currentItem();
    const command = itemCommands(item, context(item, false), recentAgentChoice()).find(
      ({ id }) => id === "new-pane",
    );
    if (!command?.children) throw new Error("Missing new Pane commands");
    return { ...command, children: command.children };
  });
  let list: HTMLUListElement | undefined;
  return (
    <div class="mobile-pane-navigation flex min-w-0 flex-1 items-center gap-2">
      <Drawer open={props.open} onOpenChange={props.onOpenChange} swipeDirection="down">
        <DrawerTrigger>
          {(trigger) => (
            <Button
              {...trigger}
              variant="ghost"
              class="mobile-pane-trigger h-11 min-w-0 flex-1 justify-start gap-2 rounded-xl bg-transparent px-2 hover:bg-interactive-hover active:bg-interactive-pressed focus-visible:shadow-focus-inset aria-expanded:bg-interactive-selected"
              aria-label={text("panes.mobile.switch")}
            >
              <span class="grid min-w-0 text-left">
                <span class="flex min-w-0 items-center gap-2 text-title font-semibold text-foreground">
                  <span class="min-w-0 truncate">
                    <IdentityLabel id={paneId} fallback={fallback} />
                  </span>
                  <AgentStatusIndicator
                    state={() => status()?.state}
                    read={() => status()?.read}
                    handled={() => status()?.handled}
                    pendingQuestion={() => status()?.pendingQuestion}
                    backgroundTasks={() => status()?.backgroundTasks}
                  />
                </span>
                {() => {
                  const cwd = props.cwd();
                  return cwd ? (
                    <span class="mobile-pane-cwd min-w-0 truncate font-[family-name:var(--terminal-font-family)] text-caption font-normal text-muted-foreground">
                      {compactCwd(cwd)}
                    </span>
                  ) : null;
                }}
              </span>
              {/* The pill and chevron end the button, so its whole width reads as one control. */}
              <span class="ml-auto flex shrink-0 items-center gap-2">
                {() =>
                  multiple() ? (
                    <span class="rounded-full bg-field px-2 text-caption text-muted-foreground tabular-nums">
                      {position}/{() => panes().length}
                    </span>
                  ) : null
                }
                <ChevronDown class="size-4 text-muted-foreground" />
              </span>
            </Button>
          )}
        </DrawerTrigger>
        <DrawerContent
          side="bottom"
          class="max-h-[calc(min(80dvh,720px)+3rem)] gap-0"
          initialFocus={() => list?.querySelector<HTMLElement>('[aria-current="true"]') ?? true}
        >
          <DrawerHeader class="shrink-0 border-b border-border">
            <DrawerTitle>
              <IdentityLabel id={() => tab().id} fallback={tabFallback} />
            </DrawerTitle>
          </DrawerHeader>
          <ScrollArea class="flex min-h-0 flex-1 flex-col overflow-hidden [&_[data-slot=scroll-area-viewport]]:min-h-0 [&_[data-slot=scroll-area-viewport]]:flex-1">
            <ul
              ref={(element) => {
                list = element;
              }}
              class="m-0 grid list-none gap-px px-2 py-2"
              aria-label={text("panes.mobile.open")}
            >
              <For each={panes} keyBy={({ pane }) => pane.id}>
                {(item) => {
                  const id = untrack(item).pane.id;
                  return (
                    <PaneRow
                      surface="sheet"
                      tab={tab}
                      projection={props.projection}
                      daemonId={props.daemonId}
                      workspaceTitle={props.workspaceTitle}
                      tabTitle={tabTitle}
                      item={item}
                      focused={() => paneId() === id}
                      pending={() => closing(id)}
                      onSelect={() => {
                        props.onSelect(untrack(tab).id, id);
                        props.onOpenChange(false);
                      }}
                    />
                  );
                }}
              </For>
            </ul>
          </ScrollArea>
          <div class="shrink-0 border-t border-border px-4 py-3">
            <DropdownMenu>
              <DropdownMenuTrigger>
                {(trigger) => (
                  <Button
                    {...trigger}
                    variant="outline"
                    class="min-h-11 w-full"
                    disabled={() => !newPane().enabled}
                  >
                    <Plus /> {() => newPane().label}
                  </Button>
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="center" class="w-auto min-w-44">
                <CommandItems commands={() => newPane().children} />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </DrawerContent>
      </Drawer>
      <ItemMenuButton
        item={currentItem}
        label={text("panes.mobile.currentMenu")}
        surface="current-pane"
        horizontalIcon
        pending={() => closing(paneId())}
        class="mobile-pane-menu size-11 rounded-full bg-transparent hover:bg-interactive-hover active:bg-interactive-pressed aria-expanded:bg-interactive-selected"
      />
    </div>
  );
}
