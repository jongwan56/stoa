import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, computed, effect, For, onCleanup, signal } from "@stoa/view";
import { LayoutFold } from "@/ui/layout-fold";
import { trackScrollEdges } from "@/workspace-shell/scroll-edges";
import {
  type PendingPermissionsProps,
  PermissionRequestCard,
  promptTitle,
} from "./permission-request";

/** Gives pending prompts their own scrollable space above the Composer. */
export function PendingPromptDock(
  props: Accessor<PendingPermissionsProps & { focusComposer?(): void }>,
): Child {
  const permissions = computed(() => props().permissions);
  const content = computed(() => {
    const pending = permissions();
    return pending.length ? pending : null;
  });

  const announcement = signal("");
  let announced = new Set<string>();
  let queued: string[] = [];
  let frame: number | undefined;
  onCleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
  effect(() => {
    const current = permissions();
    const added = current.filter(({ key }) => !announced.has(key));
    const removed = current.length < announced.size;
    announced = new Set(current.map(({ key }) => key));
    if (!added.length) {
      if (removed) announcement.set("");
      return;
    }
    queued.push(...added.map(({ request }) => promptTitle(request)));
    if (frame !== undefined) return;
    announcement.set("");
    frame = requestAnimationFrame(() => {
      frame = undefined;
      announcement.set(queued.join(". "));
      queued = [];
    });
  });

  return [
    <div class="sr-only" aria-live="polite" aria-atomic="true">
      {announcement}
    </div>,
    <LayoutFold
      content={content}
      class={() => (props().compact ? "max-h-full px-2" : "max-h-full px-4")}
      onFocusedClose={() => props().focusComposer?.()}
    >
      {(cards) => (
        <section
          aria-label={text("agentStream.prompt.pending")}
          ref={(element) => {
            const stop = trackScrollEdges(element);
            if (stop) onCleanup(stop);
          }}
          class="scroll-edges mx-auto min-h-0 w-full max-w-composer max-h-[calc(var(--composer-dock-height)/2)] overflow-y-auto overscroll-y-contain"
        >
          <div class="flex min-w-0 flex-col gap-2 p-2">
            <For each={cards} keyBy={(permission) => permission.key}>
              {(permission) =>
                PermissionRequestCard(() => ({ ...props(), permission: permission() }))
              }
            </For>
          </div>
        </section>
      )}
    </LayoutFold>,
  ];
}
