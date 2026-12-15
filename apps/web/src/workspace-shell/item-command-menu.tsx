import {
  type Accessor,
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  untrack,
} from "@stoa/view";
import { Button, type ButtonProps, type Touch } from "@/ui/button";
import { LoaderCircle, MoreHorizontal, MoreVertical } from "@/ui/icons";
import {
  ContextMenu,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuContentProps,
} from "@/ui/menu";
import { MenuShortcut } from "../components/menu-shortcut";
import type { SortableActivator } from "../components/sortable-list";
import { cn } from "../lib/utils";
import {
  commandContext,
  type ItemCommand,
  itemCommands,
  itemIdentity,
  recentAgentChoice,
  type WorkspaceItem,
} from "./item-commands";

export function CommandItems(props: {
  commands: Accessor<ItemCommand[]>;
  onRun?: (command: ItemCommand) => void;
  /** Classes for this list's own items, such as a taller row. */
  itemClass?: string;
}): Child {
  const showIcons = computed(() => props.commands().every(({ icon }) => Boolean(icon)));
  return (
    <For each={props.commands} keyBy={(command) => command.id}>
      {(value, index) => {
        const split = () => props.commands()[index() - 1]?.group !== value().group && index() > 0;
        const nested = computed(() => Boolean(value().children));
        const leading = () => {
          const Icon = value().icon;
          return showIcons() && Icon ? <Icon /> : null;
        };
        return (
          <>
            {() => (split() ? <DropdownMenuSeparator /> : null)}
            {() =>
              nested() ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    disabled={() => !value().enabled}
                    data-testid={`item-command-${value().id}`}
                  >
                    {leading}
                    {() => value().label}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent class="w-auto min-w-44">
                    <CommandItems commands={() => value().children ?? []} onRun={props.onRun} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : (
                <DropdownMenuItem
                  data-testid={`item-command-${value().id}`}
                  class={props.itemClass}
                  disabled={() => !value().enabled}
                  onClick={() => {
                    const command = untrack(value);
                    props.onRun?.(command);
                    void command.run();
                  }}
                >
                  {leading}
                  <span class="grid gap-1">
                    {() => value().label}
                    {() => {
                      const description = value().description;
                      return description ? (
                        <span class="text-caption text-muted-foreground">{description}</span>
                      ) : null;
                    }}
                  </span>
                  {() => {
                    const action = value().shortcut;
                    return action ? <MenuShortcut action={action} /> : null;
                  }}
                </DropdownMenuItem>
              )
            }
          </>
        );
      }}
    </For>
  );
}

function ItemMenuContent(
  props: Omit<MenuContentProps, "children"> & {
    item: Accessor<WorkspaceItem>;
    horizontal?: boolean;
  },
): Child {
  const context = commandContext();
  let leavesFocus = false;
  return DropdownMenuContent({
    ...props,
    get finalFocus() {
      const focus = leavesFocus ? false : undefined;
      leavesFocus = false;
      return focus;
    },
    children: () => (
      <CommandItems
        commands={() => {
          const item = props.item();
          return itemCommands(item, context(item, props.horizontal ?? false), recentAgentChoice());
        }}
        onRun={(command) => {
          leavesFocus = Boolean(command.movesFocus);
        }}
      />
    ),
  });
}

export function ItemTitleButton(
  props: ButtonProps & {
    item: Accessor<WorkspaceItem>;
    activator?: SortableActivator;
    horizontal?: boolean;
    surface: string;
    /** Whether a held touch opens the menu; rows that sort on a held touch keep it off. */
    longPress?: boolean;
  },
): Child {
  const {
    item,
    activator,
    horizontal,
    surface,
    longPress,
    class: className,
    ref,
    onDoubleClick,
    ...button
  } = props;
  const context = commandContext();
  return (
    <ContextMenu>
      <ContextMenuTrigger longPress={longPress ?? false}>
        {(trigger) => (
          <Button
            {...(activator?.props ?? {})}
            {...button}
            class={() => cn("focus-visible:shadow-focus-inset", read(className))}
            data-app-context-menu={trigger["data-app-context-menu"]}
            ref={(element: HTMLButtonElement) => {
              trigger.ref(element);
              activator?.ref(element);
              ref?.(element);
            }}
            onDoubleClick={(event) => {
              onDoubleClick?.(event);
              const current = item();
              const config = context(current, horizontal ?? false);
              const [id, fallback] = itemIdentity(current, config.labels, config.titleFor);
              if (
                !(event.target instanceof Element) ||
                event.target
                  .closest("[data-identity-title]")
                  ?.getAttribute("data-identity-title") !== id
              )
                return;
              event.stopPropagation();
              config.edit(id, fallback);
            }}
          />
        )}
      </ContextMenuTrigger>
      <ItemMenuContent
        item={item}
        horizontal={horizontal}
        class="w-auto min-w-48"
        sideOffset={2}
        data-testid={`item-menu-${surface}`}
      />
    </ContextMenu>
  );
}

export function ItemMenuButton(props: {
  item: Accessor<WorkspaceItem>;
  label: MaybeAccessor<string>;
  surface: string;
  class?: string;
  touch?: Touch;
  horizontalIcon?: boolean;
  pending?: MaybeAccessor<boolean>;
}): Child {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger>
        {(trigger) => (
          <Button
            {...trigger}
            variant="ghost"
            size="icon"
            touch={props.touch}
            class={cn("text-muted-foreground hover:text-foreground", props.class)}
            aria-label={props.label}
            aria-busy={props.pending}
            disabled={props.pending}
          >
            {() =>
              read(props.pending) ? (
                <LoaderCircle class="animate-spin" />
              ) : props.horizontalIcon ? (
                <MoreHorizontal />
              ) : (
                <MoreVertical />
              )
            }
          </Button>
        )}
      </DropdownMenuTrigger>
      <ItemMenuContent
        item={props.item}
        align="end"
        class="w-auto min-w-44"
        data-testid={`item-menu-${props.surface}`}
      />
    </DropdownMenu>
  );
}
