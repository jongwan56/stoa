import { text } from "@stoa/agent-core/i18n/text";
import { shortTokenCount } from "@stoa/agent-core/token-display";
import type { Accessor, Child } from "@stoa/view";

/** How full the context window is: the share used and the tokens behind it. */
export interface ContextUse {
  percentage: number;
  usedTokens: number;
  maxTokens: number;
}

/**
 * What the context window meter opens, on the desktop layout's hover card and a phone's sheet: the
 * share of the window used, the tokens used of the limit, and what the session has cost.
 */
export function ContextWindowDetails(props: {
  use: Accessor<ContextUse | null>;
  cost: Accessor<string | null>;
  /** The hover card says what it is; the sheet's title does instead. */
  titled: boolean;
}): Child {
  return (
    <div class="flex min-w-[200px] flex-col gap-2">
      {props.titled ? <p class="text-foreground">{text("contextWindow.title")}</p> : null}
      {() => {
        const use = props.use();
        if (!use)
          return <p class="text-meta text-muted-foreground">{text("contextWindow.noData")}</p>;
        return [
          <p class="text-foreground">
            {text("contextWindow.used", { percentage: use.percentage })}
          </p>,
          <p class="text-meta text-muted-foreground">
            {text("contextWindow.tokens", {
              used: shortTokenCount(use.usedTokens),
              max: shortTokenCount(use.maxTokens),
            })}
          </p>,
        ];
      }}
      {() => {
        const cost = props.cost();
        return cost ? (
          <p class="text-meta text-muted-foreground">
            {text("contextWindow.sessionCost", { cost })}
          </p>
        ) : null;
      }}
    </div>
  );
}
