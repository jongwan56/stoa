import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  signal,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { Globe } from "@/ui/icons";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/ui/popover";
import { sealedHostRpc } from "../api";
import { openHostLink } from "../host-preview";

type Listening = Record<string, number[]>;
const watches = new Map<string, ReturnType<typeof watchHost>>();

// All visible splits share one encrypted request. Stop while the window is hidden.
function watchHost(daemonId: string) {
  const ports = signal<Listening>({});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  function refresh() {
    clearTimeout(timer);
    request?.abort();
    if (document.hidden) {
      ports.set({});
      return;
    }
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    void sealedHostRpc<Listening>(daemonId, "agentServers", {}, "ports", { signal })
      .then((result) => {
        if (!signal.aborted) ports.set(result);
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        console.warn("Could not list Agent listeners", error);
        ports.set({});
      })
      .finally(() => {
        if (!signal.aborted) timer = setTimeout(refresh, 10000);
      });
  }
  document.addEventListener("visibilitychange", refresh);
  refresh();
  return {
    ports,
    users: 0,
    stop() {
      document.removeEventListener("visibilitychange", refresh);
      clearTimeout(timer);
      request?.abort();
    },
  };
}

export function PaneServers(props: {
  host: Accessor<string | null>;
  paneId: string;
  mobile?: boolean;
}): Child {
  const ports = signal<readonly number[]>([]);
  const host = computed(props.host);
  effect(() => {
    const id = host();
    if (!id) {
      ports.set([]);
      return;
    }
    const watch = watches.get(id) ?? watchHost(id);
    watches.set(id, watch);
    watch.users++;
    effect(() => ports.set(watch.ports()[props.paneId] ?? []));
    onCleanup(() => {
      if (--watch.users === 0) {
        watch.stop();
        watches.delete(id);
      }
    });
  });
  const open = signal(false);
  const label = text("previews.web.agentServers");
  return (
    <Show when={() => ports().length > 0}>
      <Popover open={open} onOpenChange={open.set}>
        <PopoverTrigger>
          {(trigger) => (
            <Button
              {...trigger}
              type="button"
              variant="ghost"
              size="sm"
              aria-label={label}
              class={
                props.mobile
                  ? "pane-servers size-11 shrink-0 rounded-full p-0 text-muted-foreground [&_svg]:size-5"
                  : "pane-servers h-7 gap-1 rounded-control px-2 text-caption text-muted-foreground [&_svg]:size-3.5"
              }
            >
              <Globe />
              {props.mobile ? null : (
                <span class="tabular-nums [@container(max-width:360px)]:hidden">
                  {() => (ports().length === 1 ? `:${ports()[0]}` : ports().length)}
                </span>
              )}
            </Button>
          )}
        </PopoverTrigger>
        <PopoverContent align="end" class="w-60 p-2">
          <PopoverTitle class="px-2 py-1 text-caption font-medium text-muted-foreground">
            {label}
          </PopoverTitle>
          <div class="max-h-64 overflow-y-auto">
            <For each={ports} keyBy={(port) => port}>
              {(port) => (
                <Button
                  type="button"
                  variant="ghost"
                  class="w-full justify-start font-mono text-code"
                  onClick={() => {
                    const id = host();
                    if (!id) return;
                    open.set(false);
                    void openHostLink(id, `http://localhost:${port()}/`, props.paneId);
                  }}
                >
                  {() => `localhost:${port()}`}
                </Button>
              )}
            </For>
          </div>
        </PopoverContent>
      </Popover>
    </Show>
  );
}
