import { fitTail, wordShortenings } from "@stoa/agent-core/tail-label";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";

/** An element's laid-out width, or nothing while it is not laid out (`display: none`). */
function laidOutWidth(element: Element | undefined): number | undefined {
  const width = element?.getBoundingClientRect().width ?? 0;
  return width > 0 ? width : undefined;
}

interface Widths {
  of: string;
  full?: number;
  candidates: (number | undefined)[];
}

/**
 * One line of text that shrinks with its row and, when it does not fit, ends on a whole word and
 * an ellipsis ("Ten second…"), never inside a word. It measures every shortening, so it stays
 * invisible until it knows which one fits.
 */
export function TailEllipsisText(props: {
  text: Accessor<string>;
  /** The text's ink and size; the component lays itself out. */
  class?: string;
  testID?: string;
}): Child {
  const candidates = computed(() => wordShortenings(props.text()));
  const room = signal<number | undefined>(undefined);
  const widths = signal<Widths>({ of: untrack(props.text), candidates: [] });
  let box: HTMLElement | undefined;
  let samples: HTMLElement | undefined;

  const measure = () => {
    const width = laidOutWidth(box);
    if (width !== undefined) room.set(width);
    const [full, ...shorter] = Array.from(samples?.children ?? []);
    const fullWidth = laidOutWidth(full);
    if (fullWidth === undefined) return;
    widths.set({ of: untrack(props.text), full: fullWidth, candidates: shorter.map(laidOutWidth) });
  };
  // A new text is measured once it is drawn, before the frame is painted.
  effect(() => {
    props.text();
    queueMicrotask(measure);
  });

  const decision = computed(() => {
    const current = widths();
    const known = current.of === props.text();
    return fitTail(candidates(), {
      room: room(),
      full: known ? current.full : undefined,
      shortened: known ? current.candidates : [],
    });
  });
  const look = (extra: string) => cn(extra, props.class);

  return (
    <span
      class="relative flex min-w-0 shrink"
      ref={(element) => {
        box = element;
        const resized = new ResizeObserver(measure);
        resized.observe(element);
        onCleanup(() => resized.disconnect());
      }}
    >
      {/* Sizes the box: as wide as the text, or as the row allows. */}
      <span aria-hidden="true" class={look("invisible min-w-0 shrink truncate")}>
        {props.text}
      </span>
      <span class="pointer-events-none absolute inset-0 flex items-center">
        <span
          data-testid={props.testID}
          class={() =>
            cn(
              "min-w-0 shrink truncate",
              props.class,
              decision().kind === "measuring" && "opacity-0",
            )
          }
        >
          {() => {
            const shown = decision();
            return shown.kind === "shortened" ? shown.text : props.text();
          }}
        </span>
      </span>
      <span
        aria-hidden="true"
        class="pointer-events-none invisible absolute top-0 left-0 flex items-start"
        ref={(element) => {
          samples = element;
        }}
      >
        <span class={look("shrink-0 whitespace-nowrap")}>{props.text}</span>
        <For each={candidates}>
          {(candidate) => <span class={look("shrink-0 whitespace-nowrap")}>{candidate}</span>}
        </For>
      </span>
    </span>
  );
}
