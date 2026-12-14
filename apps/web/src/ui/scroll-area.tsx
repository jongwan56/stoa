/**
 * A scrolling area with an overlay scrollbar like the system's: the bar shows while the area
 * scrolls or is pointed at and fades out at rest. Its thumb can be dragged.
 */
import { type Child, onCleanup } from "@stoa/view";
import { cn } from "@/lib/utils";

const SCROLLING_MS = 600;

export function ScrollArea(props: { class?: string; children: Child }): Child {
  let viewport!: HTMLDivElement;
  let bar!: HTMLDivElement;
  let thumb!: HTMLDivElement;
  let resting: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(resting));

  const layout = () => {
    const { scrollHeight, clientHeight, scrollTop } = viewport;
    const overflow = scrollHeight > clientHeight + 1;
    bar.hidden = !overflow;
    if (!overflow) return;
    const track = bar.clientHeight - 2;
    const size = Math.max(16, (clientHeight / scrollHeight) * track);
    const offset = (scrollTop / (scrollHeight - clientHeight)) * (track - size);
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${offset}px)`;
  };

  const onScroll = () => {
    layout();
    bar.setAttribute("data-scrolling", "");
    clearTimeout(resting);
    resting = setTimeout(() => bar.removeAttribute("data-scrolling"), SCROLLING_MS);
  };

  const drag = (event: PointerEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startTop = viewport.scrollTop;
    const ratio = viewport.scrollHeight / (bar.clientHeight - 2);
    thumb.setPointerCapture(event.pointerId);
    const moveThumb = (next: PointerEvent) => {
      viewport.scrollTop = startTop + (next.clientY - startY) * ratio;
    };
    const end = () => {
      thumb.removeEventListener("pointermove", moveThumb);
      thumb.removeEventListener("pointerup", end);
      thumb.removeEventListener("pointercancel", end);
    };
    thumb.addEventListener("pointermove", moveThumb);
    thumb.addEventListener("pointerup", end);
    thumb.addEventListener("pointercancel", end);
  };

  return (
    <div
      data-slot="scroll-area"
      class={cn("relative", props.class)}
      onPointerEnter={() => bar.setAttribute("data-hovering", "")}
      onPointerLeave={() => bar.removeAttribute("data-hovering")}
      ref={(root) => {
        const observer = new ResizeObserver(layout);
        observer.observe(root);
        const content = viewport.firstElementChild;
        if (content) observer.observe(content);
        onCleanup(() => observer.disconnect());
        requestAnimationFrame(layout);
      }}
    >
      <div
        data-slot="scroll-area-viewport"
        class="size-full overflow-auto rounded-[inherit] [scrollbar-width:none] transition-[color,outline-color] duration-standard ease-standard outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus [&::-webkit-scrollbar]:hidden"
        ref={(element) => {
          viewport = element;
        }}
        onScroll={onScroll}
      >
        {props.children}
      </div>
      <div
        data-slot="scroll-area-scrollbar"
        data-orientation="vertical"
        data-vertical=""
        aria-hidden="true"
        ref={(element) => {
          bar = element;
        }}
        class="absolute top-0 right-0 bottom-0 flex touch-none p-px opacity-0 transition-opacity duration-standard ease-standard select-none data-hovering:opacity-100 data-scrolling:opacity-100 data-scrolling:duration-0 data-vertical:h-full data-vertical:w-2.5 data-vertical:border-l data-vertical:border-l-transparent"
      >
        <div
          data-slot="scroll-area-thumb"
          class="relative w-full rounded-full bg-border"
          ref={(element) => {
            thumb = element;
          }}
          onPointerDown={drag}
        />
      </div>
    </div>
  );
}
