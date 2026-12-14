import { toHighlightSegments } from "@stoa/agent-core/components/ui/highlighted-text-segments";
import type { TextSpan } from "@stoa/agent-core/text-search";
import type { Child } from "@stoa/view";

/**
 * The name of a `/` or `@` suggestion, on one line in the body type: it takes at most 60% of its row
 * and ends in an ellipsis when cut. Characters the query matched are marked with the pressed fill,
 * since the looser matches (subsequence, typos) pick characters a reader would not spot; the fill
 * stays quiet in both themes where the accent would shout down a list of results.
 */
export function HighlightedText(props: {
  text: string;
  /** Where the query matched, as ordered, separate character spans. */
  ranges?: readonly TextSpan[];
}): Child {
  const { text, ranges } = props;
  const parts = ranges?.length ? toHighlightSegments(text, ranges) : null;
  return (
    <span class="max-w-[60%] shrink-0 truncate text-ui font-normal text-foreground">
      {parts
        ? parts.map((part) =>
            part.marked ? (
              <mark class="bg-interactive-pressed text-foreground">{part.text}</mark>
            ) : (
              <span>{part.text}</span>
            ),
          )
        : text}
    </span>
  );
}
