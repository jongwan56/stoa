import {
  type Accessor,
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  read,
  Show,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { presence } from "./presence";

/** A row that grows in the surrounding layout and keeps its last contents through the exit. */
export function LayoutFold<T extends object>(props: {
  content: Accessor<T | null>;
  class?: MaybeAccessor<string>;
  onFocusedClose?(): void;
  children(content: Accessor<T>): Child;
}): Child {
  const open = computed(() => props.content() !== null);
  const fold = presence(open);
  return (
    <Show when={fold.mounted}>
      {() => {
        const first = untrack(props.content);
        if (first === null) return null;
        let last = first;
        const content = computed(() => (last = props.content() ?? last));
        return (
          <div
            ref={(element) => {
              fold.attach(element);
              effect(() => {
                const exiting = !open();
                if (exiting && element.contains(element.ownerDocument.activeElement))
                  untrack(() => props.onFocusedClose?.());
                element.inert = exiting;
              });
            }}
            class={() =>
              cn(
                "layout-fold grid min-h-0 grid-rows-[0fr] overflow-hidden opacity-0 transition-[grid-template-rows,opacity] duration-layout ease-emphasized",
                read(props.class),
              )
            }
          >
            {props.children(content)}
          </div>
        );
      }}
    </Show>
  );
}
