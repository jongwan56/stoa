import { text } from "@stoa/agent-core/i18n/text";
import type { PlanState } from "@stoa/agent-core/tool-card-data";
import { type Accessor, type Child, computed, signal, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { ChevronRight } from "@/ui/icons";
import { disclosureHold } from "../stream/disclosure";
import { type PromptLinks, PromptMarkdown } from "./prompt-markdown";

export type { PlanState } from "@stoa/agent-core/tool-card-data";

export interface PlanCardProps {
  /** The title while the plan waits for an answer; "Plan" unless given. */
  title?: string;
  /** The plan, in Markdown. */
  text: string;
  /** Where the plan stands; a plan without one is titled as a pending one. */
  outcome?: PlanState;
  /** Leave out the margin that sets the card apart in the conversation. */
  flush?: boolean;
  testID?: string;
  links: PromptLinks;
}

/** What the title says for each outcome. */
function titleOf(outcome: PlanState, pending: string | undefined): string {
  switch (outcome) {
    case "approved":
      return text("agentStream.permission.approvedPlan");
    case "rejected":
      return text("agentStream.permission.rejectedPlan");
    case "canceled":
      return text("agentStream.permission.canceledPlan");
    case "pending":
      return pending ?? text("agentStream.permission.plan");
  }
}

/**
 * A plan the agent proposed, on a filled card. Its title says where the plan stands and folds the
 * plan under it. A rejected or canceled plan starts folded, any other open; when its outcome
 * changes it starts over in the new one.
 */
export function PlanCard(props: Accessor<PlanCardProps>): Child {
  const outcome = computed(() => props().outcome);
  return () => {
    const current = outcome();
    return untrack(() => <Plan props={props} outcome={current} />);
  };
}

function Plan(given: { props: Accessor<PlanCardProps>; outcome: PlanState | undefined }): Child {
  const { props, outcome } = given;
  const open = signal(outcome !== "rejected" && outcome !== "canceled");
  const hold = disclosureHold();
  const title = () => titleOf(outcome ?? "pending", props().title);
  return (
    <Collapsible
      open={open}
      onOpenChange={() => hold(() => open.update((shown) => !shown))}
      data-testid={props().testID}
      class={() =>
        cn(
          "flex flex-col gap-2 rounded-md border border-border bg-field p-3",
          !props().flush && "my-3",
        )
      }
    >
      <CollapsibleTrigger
        aria-label={title}
        class="flex min-h-6 cursor-pointer flex-row items-center gap-2 rounded-sm text-left outline-none focus-visible:shadow-focus-ring"
      >
        <ChevronRight
          size={16}
          class={() => cn("shrink-0 text-muted-foreground", open() && "rotate-90")}
        />
        <span class="shrink text-ui text-foreground">{title}</span>
      </CollapsibleTrigger>
      <CollapsibleContent class="flex flex-col gap-2">
        {PromptMarkdown(() => ({ text: props().text, links: props().links }))}
      </CollapsibleContent>
    </Collapsible>
  );
}
