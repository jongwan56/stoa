import { type Child, For, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import {
  APP_SHORTCUTS,
  type AppShortcutAction,
  installAppShortcuts,
  prefixKeyLabel,
} from "../app-shortcuts";

/**
 * Runs the app's keyboard shortcuts while it lives and shows the keys a pending prefix can
 * finish with.
 */
export function AppShortcuts(props: { onAction: (action: AppShortcutAction) => void }): Child {
  const pending = signal(false);
  onCleanup(installAppShortcuts({ run: (action) => props.onAction(action), pending: pending.set }));
  return (
    <Show when={pending}>
      <div
        role="status"
        aria-label={text("shortcuts.prefix.label")}
        class="pointer-events-none fixed right-4 bottom-4 z-50 w-64 rounded-xl border border-border bg-surface p-4 text-caption text-foreground shadow-layer-popover"
      >
        <p class="mb-3 font-medium">{text("shortcuts.prefix.title")}</p>
        <dl class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2">
          <For each={APP_SHORTCUTS} keyBy={(item) => item.action}>
            {(item) => (
              <>
                <dt>{item().label}</dt>
                <dd>
                  <kbd class="font-mono">{() => prefixKeyLabel(item().action)}</kbd>
                </dd>
              </>
            )}
          </For>
        </dl>
        <p class="mt-3 text-meta text-muted-foreground">{text("shortcuts.prefix.footer")}</p>
      </div>
    </Show>
  );
}
