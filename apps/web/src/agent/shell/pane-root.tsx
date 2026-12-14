/**
 * The root of an Agent or work Pane: the element marked `data-agent-root` its content draws in, and
 * what that content reads of the Pane (`panels/pane-context`). It takes the Pane's shortcuts while
 * the Pane has the keyboard, keeps the Pane's toasts at its top, gives its panels a floating layer,
 * asks the Pane's confirmation questions, and gives the Composer the agent's early start and the
 * saving of choices into the agent's own settings.
 */

import type { ConversationController } from "@stoa/agent-core/controller";
import { focusAreaOf } from "@stoa/agent-core/focused-pane";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { openPaneTarget } from "@stoa/agent-core/navigation";
import { overlayOpen } from "@stoa/agent-core/overlays";
import { createPaneShortcutMatcher } from "@stoa/agent-core/pane-shortcuts";
import type { PaneTarget } from "@stoa/agent-core/pane-target";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import { createShortcutRouter, type ShortcutRouter } from "@stoa/agent-core/shortcut-router";
import { type Accessor, type Child, computed, effect, onCleanup } from "@stoa/view";
import { surfaceActive } from "@/ui/surface";
import { createNativeSettings, NativeSettingsContext } from "../agent-controls/native-settings";
import { PrepareAgent } from "../composer/prepare-agent";
import { ConfirmDialogHost } from "../overlays/confirm-dialog";
import { FloatingPanelLayer } from "../overlays/floating-panel-portal";
import { PaneContext, type PaneScope } from "../panels/pane-context";
import { installCoreCapabilities } from "./core-capabilities";
import { type Toasts, ToastViewport } from "./toast";

installCoreCapabilities();

export interface AgentPaneRootProps {
  controller: ConversationController;
  target: Accessor<PaneTarget>;
  workspaceDirectory?: string;
  /** The Pane is the focused Pane of its Tab; it takes the keyboard while it is also shown. */
  focused: Accessor<boolean>;
  /** The Pane's toasts, which its caller also shows Stoa's own errors in. */
  toasts: Toasts;
  /** Shared and subagent conversations hide what changes the agent. */
  readOnly?: boolean;
  /** Choices go into the agent owner's settings; never a share link guest's. */
  savesSettings?: boolean;
  children: Child;
}

export function AgentPaneRoot(props: AgentPaneRootProps): Child {
  const { controller, toasts } = props;
  const shown = surfaceActive();
  const interactive = computed(() => shown() && props.focused());
  const keys = createShortcutRouter();
  const target = props.target;
  const pane: PaneScope = {
    serverId: controller.serverId,
    model: controller.model,
    workspaceId: controller.viewId,
    tabId: controller.viewId,
    workspaceDirectory: props.workspaceDirectory,
    host: props.readOnly ? "sheet" : "main",
    target,
    shown,
    interactive,
    toast: toasts.api,
    keys,
    openTab: (next) => openPaneTarget({ serverId: controller.serverId, target: next }),
    openFileInWorkspace: (location) => controller.transport?.openFile(location.path, location),
    // The Host promotes a submitted draft; the agent's /clear puts a new draft in the Pane's place.
    retargetCurrentTab(next) {
      if (next.kind === "agent" && target().kind === "draft") return;
      if (next.kind !== "draft")
        throw new Error("Pane retargeting is not available on this screen");
      controller.replaceWithDraft({
        kind: "draft",
        draftId: next.draftId,
        newAgent: true,
        setup: next.setup,
        attachments: [],
      });
    },
  };
  const settings =
    props.savesSettings === false
      ? null
      : createNativeSettings((input) => controller.saveNativeSettings(input), toasts.api);

  let element!: HTMLDivElement;
  paneShortcuts({ enabled: interactive, pane: () => element, keys });

  return (
    <div
      ref={(root) => {
        element = root;
      }}
      class="agent-pane flex h-full min-h-0 flex-col"
      data-agent-root
      data-text-selectable
    >
      <PaneContext.Provider value={pane}>
        <PrepareAgent.Provider value={() => controller.prepareAgent()}>
          <NativeSettingsContext.Provider value={settings}>
            <FloatingPanelLayer>{props.children}</FloatingPanelLayer>
            <ConfirmDialogHost />
          </NativeSettingsContext.Provider>
        </PrepareAgent.Provider>
      </PaneContext.Provider>
      <ToastViewport toasts={toasts} />
    </div>
  );
}

/** Whether a dialog, menu or popover of Stoa's own, outside this Pane, is open. */
function stoaLayerOpen(pane: HTMLElement | undefined) {
  return Array.from(
    document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]'),
  ).some((layer) => !pane?.contains(layer));
}

/**
 * Routes the Composer focus shortcut while the Pane is enabled and
 * the key is pressed inside it or with nothing focused. An open overlay or input method composition
 * takes priority.
 */
function paneShortcuts(input: {
  enabled: Accessor<boolean>;
  pane: () => HTMLElement | undefined;
  keys: ShortcutRouter;
}) {
  effect(() => {
    if (!input.enabled()) return;
    const accept = createPaneShortcutMatcher(onMac());
    const keydown = (event: KeyboardEvent) => {
      const target = event.target;
      const pane = input.pane();
      const inPane = target instanceof Node && Boolean(pane?.contains(target));
      if (!inPane && target !== document.body) return;
      if (event.defaultPrevented || isComposingKey(event) || overlayOpen() || stoaLayerOpen(pane))
        return;
      const action = accept(event, focusAreaOf(target));
      if (!action || !input.keys.run(action)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", keydown, true);
    onCleanup(() => window.removeEventListener("keydown", keydown, true));
  });
}
