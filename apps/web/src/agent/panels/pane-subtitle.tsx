import type { Accessor, Child } from "@stoa/view";

/**
 * One muted line of facts about a pane's agent, under the pane's header and above its stream:
 * model, thinking, tokens. Provider subagents get it from the daemon; an agent shown without
 * its composer gets it from the same facts the composer's controls show.
 */
export function PaneSubtitle(props: { text: Accessor<string>; testID?: string }): Child {
  return (
    <div class="shrink-0 border-b border-border px-3 py-1">
      <p data-testid={props.testID} class="truncate text-caption text-muted-foreground">
        {props.text}
      </p>
    </div>
  );
}
