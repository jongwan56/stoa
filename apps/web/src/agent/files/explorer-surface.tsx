import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import type { ExplorerSort } from "@stoa/agent-core/explorer-preferences";
import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import { ChevronDown, Eye, EyeOff, FilePlus, FolderPlus, RotateCw } from "@/ui/icons";
import { ICON_BUTTON_GLYPH_SIZE } from "../controls/icon-button";
import {
  PaneContentToolbar,
  ToolbarButton,
  ToolbarControls,
  toolbarEndPadding,
} from "../controls/pane-toolbar";
import { LoadingSpinner } from "../display/loading-spinner";

const CENTERED = "flex flex-1 flex-col items-center justify-center gap-2 p-4";

/** The explorer has no workspace to show, or is waiting for the Host to list it. */
export function ExplorerNotice(props: { loading: boolean }): Child {
  return (
    <div class={CENTERED}>
      {props.loading ? (
        <span class="text-muted-foreground">
          <LoadingSpinner color="currentColor" size="small" />
        </span>
      ) : null}
      <p class={props.loading ? "text-ui text-muted-foreground" : "text-ui text-destructive"}>
        {text(
          props.loading
            ? "workspace.fileExplorer.states.loading"
            : "workspace.fileExplorer.states.unavailable",
        )}
      </p>
    </div>
  );
}

/** A listing failed: what the Host said, a way to try again, and a way back when a row is picked. */
export function ListingFailed(props: {
  message: Accessor<string>;
  canGoBack: Accessor<boolean>;
  onBack(): void;
  onRetry(): void;
}): Child {
  return (
    <div class={CENTERED}>
      <p class="text-center text-ui text-destructive">{props.message}</p>
      <div class="flex items-center gap-2">
        {() =>
          props.canGoBack()
            ? untrack(() => (
                <Button variant="outline" size="sm" touch="grow" onClick={() => props.onBack()}>
                  {text("workspace.fileExplorer.actions.back")}
                </Button>
              ))
            : null
        }
        <Button variant="outline" size="sm" touch="grow" onClick={() => props.onRetry()}>
          {text("workspace.fileExplorer.actions.retry")}
        </Button>
      </div>
    </div>
  );
}

/** The workspace shows nothing: it has no files, or none but hidden ones while those are hidden. */
export function NothingShown(props: { showsHidden: Accessor<boolean> }): Child {
  return (
    <div class={CENTERED}>
      <p class="text-center text-ui text-muted-foreground">
        {() =>
          text(
            props.showsHidden()
              ? "workspace.fileExplorer.empty.noFiles"
              : "workspace.fileExplorer.empty.noVisibleFiles",
          )
        }
      </p>
    </div>
  );
}

const glyph = { size: ICON_BUTTON_GLYPH_SIZE, color: "currentColor" };

/**
 * The bar over the tree: the sort, which turns from name to modified to size, on the left; on the
 * right a new file and a new folder (where the Host can make them), whether hidden files show (the
 * toggle reads as on while they are hidden) and a refresh, a spinner while it runs.
 */
export function ExplorerToolbar(props: {
  sort: Accessor<ExplorerSort>;
  showsHidden: Accessor<boolean>;
  refreshing: Accessor<boolean>;
  canCreate: Accessor<boolean>;
  onSort(): void;
  onToggleHidden(): void;
  onRefresh(): void;
  onCreate(kind: "file" | "directory"): void;
}): Child {
  return (
    <PaneContentToolbar>
      <div
        class="flex flex-1 items-center justify-between bg-background"
        style={() => ({
          "padding-right": `${toolbarEndPadding(isNarrowWindow(), "glyph")}px`,
        })}
      >
        <Button
          variant="ghost"
          size="xs"
          class="ml-2 gap-1 px-1 text-muted-foreground"
          onClick={() => props.onSort()}
        >
          {() => text(`workspace.fileExplorer.sort.${props.sort()}`)}
          <ChevronDown class="size-3" />
        </Button>
        <ToolbarControls>
          {() =>
            props.canCreate()
              ? untrack(() => [
                  <ToolbarButton
                    label={text("workspace.fileActions.newFile")}
                    onPress={() => props.onCreate("file")}
                  >
                    <FilePlus {...glyph} />
                  </ToolbarButton>,
                  <ToolbarButton
                    label={text("workspace.fileActions.newFolder")}
                    onPress={() => props.onCreate("directory")}
                  >
                    <FolderPlus {...glyph} />
                  </ToolbarButton>,
                ])
              : null
          }
          <ToolbarButton
            label={text("workspace.fileExplorer.actions.hideHiddenFiles")}
            tooltip={() =>
              text(
                props.showsHidden()
                  ? "workspace.fileExplorer.actions.hideHiddenFiles"
                  : "workspace.fileExplorer.actions.showHiddenFiles",
              )
            }
            selected={() => !props.showsHidden()}
            aria-pressed={() => !props.showsHidden()}
            onPress={() => props.onToggleHidden()}
          >
            {() => (props.showsHidden() ? <Eye {...glyph} /> : <EyeOff {...glyph} />)}
          </ToolbarButton>
          <ToolbarButton
            label={() =>
              text(
                props.refreshing()
                  ? "workspace.fileExplorer.actions.refreshing"
                  : "workspace.fileExplorer.actions.refresh",
              )
            }
            disabled={props.refreshing}
            onPress={() => props.onRefresh()}
          >
            <div class="flex size-4 items-center justify-center">
              {() =>
                props.refreshing() ? (
                  <LoadingSpinner size={ICON_BUTTON_GLYPH_SIZE} color="currentColor" />
                ) : (
                  <RotateCw {...glyph} />
                )
              }
            </div>
          </ToolbarButton>
        </ToolbarControls>
      </div>
    </PaneContentToolbar>
  );
}
