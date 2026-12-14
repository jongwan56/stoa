import { text } from "@stoa/agent-core/i18n/text";
import type { Accessor, Child } from "@stoa/view";
import { PendingQuestionIcon } from "@/components/agent-status-indicator";
import { Alert } from "@/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { ChevronRight, ShieldAlert } from "@/ui/icons";

type PromptHeading = { kind: "approval" | "question"; title: string };

function PromptTitle({ kind, title }: PromptHeading): Child {
  const Icon = kind === "question" ? PendingQuestionIcon : ShieldAlert;
  return (
    <span class="flex min-w-0 items-start gap-2 text-title font-semibold text-foreground [overflow-wrap:anywhere]">
      <span class="flex h-[1lh] shrink-0 items-center">
        <Icon class="size-4 text-warning" />
      </span>
      <span>{title}</span>
    </span>
  );
}

/** A disclosure inside a prompt, optionally headed by the prompt's title. */
export function PromptDetails(props: {
  title: string;
  children: Child;
  open?: boolean;
  heading?: PromptHeading;
}): Child {
  return (
    <Collapsible defaultOpen={props.open} class="flex min-w-0 flex-col gap-2">
      <CollapsibleTrigger
        aria-label={props.title}
        class="group flex min-h-6 cursor-pointer items-center gap-2 rounded-sm text-left text-control text-muted-foreground outline-none focus-visible:shadow-focus-ring"
      >
        {props.heading ? <PromptTitle {...props.heading} /> : props.title}
        <ChevronRight class="size-4 shrink-0 text-muted-foreground group-aria-expanded:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent class="flex min-w-0 flex-col gap-2">{props.children}</CollapsibleContent>
    </Collapsible>
  );
}

/** The shared treatment for a request waiting on the person. */
export function PromptCard(
  props: PromptHeading & {
    children: Child;
    actions: Child;
    failed: Accessor<boolean>;
    foldable?: boolean;
    testID?: string;
  },
): Child {
  return (
    <section
      aria-label={props.title}
      data-testid={props.testID}
      class="flex min-w-0 flex-col gap-2 rounded-xl bg-warning-surface p-3"
    >
      {props.foldable ? (
        <PromptDetails title={props.title} heading={props} open>
          {props.children}
        </PromptDetails>
      ) : (
        [<PromptTitle {...props} />, props.children]
      )}
      {() => (props.failed() ? <Alert>{text("agentStream.prompt.responseFailed")}</Alert> : null)}
      <div class="flex flex-wrap items-center gap-2">{props.actions}</div>
    </section>
  );
}
