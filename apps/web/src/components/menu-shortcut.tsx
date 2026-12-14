import type { Child } from "@stoa/view";
import { DropdownMenuShortcut } from "@/ui/menu";
import { type AppShortcutAction, menuShortcutLabel } from "../app-shortcuts";

/** The Desktop chord of a menu command, set at the item's end as system menus do. */
export function MenuShortcut(props: { action: AppShortcutAction }): Child {
  const label = menuShortcutLabel(props.action);
  return label ? <DropdownMenuShortcut>{label}</DropdownMenuShortcut> : null;
}
