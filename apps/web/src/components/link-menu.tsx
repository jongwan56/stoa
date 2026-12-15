import type { WebLinkTarget } from "@stoa/agent-core/external-link";
import { type Accessor, type Child, computed } from "@stoa/view";
import { text } from "@/i18n/text";
import {
  Code,
  Copy,
  ExternalLink,
  File,
  FolderOpen,
  Globe,
  Mail,
  SquareArrowOutUpRight,
} from "@/ui/icons";
import { ContextMenu, ContextMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/ui/menu";

const copy = (value: string) => void navigator.clipboard.writeText(value);

/** Where a web link can open, and copying its address. */
export function WebLinkMenuItems(props: {
  address: () => string;
  open: (target: WebLinkTarget) => void;
}): Child {
  return [
    <DropdownMenuItem onClick={() => props.open("pane")}>
      <Globe /> {text("previews.links.openInBrowserPane")}
    </DropdownMenuItem>,
    <DropdownMenuItem onClick={() => props.open("external")}>
      <ExternalLink /> {text("previews.links.openExternal")}
    </DropdownMenuItem>,
    <DropdownMenuItem onClick={() => copy(props.address())}>
      <Copy /> {text("previews.links.copyLink")}
    </DropdownMenuItem>,
  ];
}

export function AppLinkMenuItems(props: {
  address: () => string;
  open: () => void;
  openHost?: () => void;
}): Child {
  return [
    <DropdownMenuItem onClick={props.open}>
      <ExternalLink /> {text("message.fileLinks.openApp")}
    </DropdownMenuItem>,
    props.openHost ? (
      <DropdownMenuItem onClick={props.openHost}>
        <File /> {text("previews.links.openInStoa")}
      </DropdownMenuItem>
    ) : null,
    <CopyLinkMenuItem address={props.address} />,
  ];
}

/** Writing to a mail address in the mail app, and copying the address. */
export function MailLinkMenuItems(props: { address: () => string; open: () => void }): Child {
  return [
    <DropdownMenuItem onClick={props.open}>
      <Mail /> {text("previews.links.sendMail")}
    </DropdownMenuItem>,
    <DropdownMenuItem
      onClick={() =>
        copy(
          props
            .address()
            .replace(/^mailto:/i, "")
            .split("?")[0] ?? "",
        )
      }
    >
      <Copy /> {text("previews.links.copyEmail")}
    </DropdownMenuItem>,
  ];
}

/** What a link to a Host file or folder offers. */
export interface FileLinkActions {
  /** Opens it where a press does: a file Pane, an explorer, or a browser Pane for a page. Absent
   * where Stoa cannot open the Host's files, as in a Terminal. */
  open?: () => void;
  /** Present for a page Stoa shows as one (HTML), whose source opens in a file Pane. */
  openSource?: () => void;
  /** Present when the Host is this computer, whose file manager this device drives. */
  local?: { fileManager: string; open(): void; reveal(): void };
  copyPath(): void;
}

/** Opening a Host file or folder in Stoa or, on its own computer, in its apps, and copying its path. */
export function FileLinkMenuItems(props: { actions: FileLinkActions }): Child {
  const { actions } = props;
  return [
    actions.open ? (
      <DropdownMenuItem onClick={actions.open}>
        {actions.openSource
          ? [<Globe />, ` ${text("previews.links.openInBrowserPane")}`]
          : [<File />, ` ${text("previews.links.openInStoa")}`]}
      </DropdownMenuItem>
    ) : null,
    actions.openSource ? (
      <DropdownMenuItem onClick={actions.openSource}>
        <Code /> {text("previews.links.openSource")}
      </DropdownMenuItem>
    ) : null,
    actions.local
      ? [
          <DropdownMenuItem onClick={actions.local.open}>
            <SquareArrowOutUpRight /> {text("previews.links.openDefaultApp")}
          </DropdownMenuItem>,
          <DropdownMenuItem onClick={actions.local.reveal}>
            <FolderOpen />{" "}
            {text("previews.links.reveal", { fileManager: actions.local.fileManager })}
          </DropdownMenuItem>,
        ]
      : null,
    <DropdownMenuItem onClick={actions.copyPath}>
      <Copy /> {text("previews.links.copyPath")}
    </DropdownMenuItem>,
  ];
}

/** The one choice of a link that leads nowhere Stoa opens: copying its address. */
export function CopyLinkMenuItem(props: { address: () => string }): Child {
  return (
    <DropdownMenuItem onClick={() => copy(props.address())}>
      <Copy /> {text("previews.links.copyLink")}
    </DropdownMenuItem>
  );
}

/**
 * The context menu a secondary click or long press opens on a link. `items` draws its choices, or
 * is null to leave the page its own menu, as a browser's for a web link.
 */
export function LinkContextMenu(props: {
  items: Accessor<(() => Child) | null>;
  children: (trigger: {
    ref: (element: HTMLElement) => void;
    "data-app-context-menu": () => string | undefined;
  }) => Child;
}): Child {
  const enabled = computed(() => props.items() !== null);
  return (
    <ContextMenu>
      <ContextMenuTrigger disabled={() => !enabled()}>
        {(trigger) =>
          props.children({
            ref: trigger.ref,
            "data-app-context-menu": () =>
              enabled() ? trigger["data-app-context-menu"] : undefined,
          })
        }
      </ContextMenuTrigger>
      <DropdownMenuContent class="w-auto min-w-48">{() => props.items()?.()}</DropdownMenuContent>
    </ContextMenu>
  );
}
