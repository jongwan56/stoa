import { agentText } from "@stoa/agent-core/agent-text";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import type { PendingPermission } from "@stoa/agent-core/pane-model";
import { readQuestions } from "@stoa/agent-core/question-form";
import { action } from "@stoa/agent-core/resource";
import { hasMeaningfulToolCallDetail } from "@stoa/agent-core/tool-disclosure";
import type {
  AgentPermissionAction,
  AgentPermissionRequest,
  AgentPermissionResponse,
  ToolCallDetail,
} from "@stoa/agent-protocol/agent-types";
import { stripCwdPrefix } from "@stoa/agent-protocol/path-utils";
import { type Accessor, type Child, computed, signal, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Check, X } from "@/ui/icons";
import { Input } from "@/ui/input";
import { ScrollableCodeSurface } from "../code/scrollable-code-surface";
import {
  CallDetails,
  detailRepeatsText,
  distinctUnknownDetail,
  RawCopy,
} from "../tool-calls/call-details";
import { PlanCard } from "./plan-card";
import { PromptCard, PromptDetails } from "./prompt-card";
import { type PromptLinks, PromptMarkdown } from "./prompt-markdown";
import { QuestionFormCard } from "./question-form-card";
import { ReplyButton } from "./reply-button";

export interface PendingPermissionsProps {
  permissions: readonly PendingPermission[];
  client: StoaDaemonClient | null;
  /** The Pane's working directory, which file paths are named from. */
  cwd?: string;
  links: PromptLinks;
  compact: boolean;
}

type CardProps = Omit<PendingPermissionsProps, "permissions" | "compact"> & {
  permission: PendingPermission;
};

/** Whether two copies of a request, as the wire sends them, say the same. */
const sameRequest = (before: AgentPermissionRequest, after: AgentPermissionRequest) =>
  before === after || JSON.stringify(before) === JSON.stringify(after);

/** How long the Host has to take an answer. */
const ANSWER_TIMEOUT = 15_000;

/** The title shown on the card and announced when it arrives. */
export function promptTitle(request: AgentPermissionRequest): string {
  if (request.kind === "unsupported")
    return text("agentStream.unsupported.request", { kind: request.name });
  if (request.kind === "plan") return text("agentStream.permission.plan");
  if (request.title !== undefined)
    return agentText(request.titleText, request.title, request.provider);
  if (request.kind === "question") return text("agentStream.prompt.question");
  return request.name ?? text("agentStream.permission.required");
}

/**
 * The actions a request offers: the provider's own, or deny and accept (implement, for a plan). A
 * request the conversation cannot answer offers only to decline it.
 */
function actionsOf(request: AgentPermissionRequest): AgentPermissionAction[] {
  if (request.kind === "unsupported")
    return [
      {
        id: "decline",
        label: text("agentStream.unsupported.decline"),
        behavior: "deny",
      },
    ];
  if (request.actions?.length) return request.actions;
  const accept = request.kind === "plan" ? "implement" : "accept";
  return [
    {
      id: "accept",
      label: text(`agentStream.permission.${accept}`),
      behavior: "allow",
    },
    {
      id: "reject",
      label: text("agentStream.permission.deny"),
      behavior: "deny",
      intent: "dismiss",
    },
  ];
}

/**
 * What an action is called. Declining and implementing go by the App's words; any other action by
 * the provider's, in the App's language where the runtime says what it means.
 */
function nameOf(choice: AgentPermissionAction, provider: string): string {
  if (choice.intent === "dismiss") return text("agentStream.permission.deny");
  if (choice.intent === "implement") return text("agentStream.permission.implement");
  return agentText(choice.labelText, choice.label, provider);
}

/** The first choice of each answer is the card's accept or deny; the rest go by their ids. */
function testIdOf(
  choice: AgentPermissionAction,
  choices: readonly AgentPermissionAction[],
): string {
  const first = choices.find((other) => other.behavior === choice.behavior);
  if (first !== choice) return `permission-request-action-${choice.id}`;
  return choice.behavior === "deny" ? "permission-request-deny" : "permission-request-accept";
}

/** The file a read, a write or an edit asks about. */
function fileOf(detail: ToolCallDetail): string | undefined {
  switch (detail.type) {
    case "read":
    case "write":
    case "edit":
      return detail.filePath || undefined;
  }
}

/** The plan a request carries: the Host's, else the one in its detail or input. */
function planOf(request: AgentPermissionRequest): string | undefined {
  const fromHost = request.metadata?.planText;
  if (typeof fromHost === "string" && fromHost) return fromHost;
  if (request.detail?.type === "plan" && request.detail.text) return request.detail.text;
  const fromInput = request.input?.plan;
  return typeof fromInput === "string" ? fromInput : undefined;
}

/**
 * One prompt waiting for the user. Questions are a question card. Any other request shows what it
 * asks above its actions: a plan as a plan card, a request the conversation cannot answer as the
 * copy of what it carried, and the rest as their title, description, the file they touch, a plan
 * they carry and the tool call's details. The answer goes to the Host once, with the action
 * chosen; the pressed button turns to a spinner until the Host takes it.
 */
export function PermissionRequestCard(props: Accessor<CardProps>): Child {
  const { agentId, request: first } = untrack(props).permission;
  // A request is answered under the id it arrived with; what it shows follows its content.
  const request = computed(() => props().permission.request, { equals: sameRequest });
  const links = () => props().links;
  const chosen = signal<string | null>(null);
  const answer = action(async (response: AgentPermissionResponse) => {
    const { client } = untrack(props);
    if (!client) throw new Error(text("common.errors.daemonClientUnavailable"));
    return client.respondToPermissionAndWait(agentId, first.id, response, ANSWER_TIMEOUT);
  });
  const waiting = computed(() => answer.state().status === "pending");
  const failed = computed(() => answer.state().status === "error");
  const respond = (response: AgentPermissionResponse, choice: string | null = null) => {
    if (untrack(waiting)) return;
    if (first.kind === "unsupported" && response.behavior !== "deny") return;
    chosen.set(choice);
    // The action's error state is rendered inline by either prompt.
    void answer(response).catch(() => {});
  };

  if (first.kind === "question") {
    const questions = computed(() => readQuestions(request().input));
    return () => {
      const asked = questions();
      if (!asked) return null;
      return untrack(() =>
        QuestionFormCard(() => ({
          title: promptTitle(request()),
          questions: asked,
          input: request().input,
          responding: waiting(),
          failed: failed(),
          respond,
          links: links(),
        })),
      );
    };
  }

  // The words a choice that takes them was given; they go with it as the answer's message.
  const words = new Map<string, string>();
  const choose = (choice: AgentPermissionAction) => {
    const said = choice.input ? words.get(choice.id)?.trim() : undefined;
    respond(
      choice.behavior === "allow"
        ? { behavior: "allow", selectedActionId: choice.id }
        : { behavior: "deny", selectedActionId: choice.id, ...(said ? { message: said } : {}) },
      choice.id,
    );
  };

  const buttons = (shown: AgentPermissionRequest): Child => {
    const choices = actionsOf(shown);
    const allow = choices.filter((choice) => choice.behavior === "allow");
    const deny = choices.filter((choice) => choice.behavior === "deny");
    return [...allow, ...deny].map((choice) => {
      const button = (
        <ReplyButton
          variant={
            choice.behavior === "deny" ? "outline" : choice === allow[0] ? "default" : "secondary"
          }
          icon={choice.behavior === "allow" ? Check : X}
          label={nameOf(choice, shown.provider)}
          description={
            choice.description
              ? agentText(choice.descriptionText, choice.description, shown.provider)
              : undefined
          }
          busy={() => waiting() && chosen() === choice.id}
          disabled={waiting}
          testID={testIdOf(choice, choices)}
          onPress={() => choose(choice)}
        />
      );
      if (!choice.input) return button;
      return (
        <WordedChoice
          placeholder={agentText(
            choice.input.placeholderText,
            choice.input.placeholder,
            shown.provider,
          )}
          disabled={waiting}
          written={words.get(choice.id) ?? ""}
          write={(said) => words.set(choice.id, said)}
          submit={() => choose(choice)}
          button={button}
        />
      );
    });
  };

  return () => {
    const shown = request();
    return untrack(() => {
      const title = promptTitle(shown);
      const description = shown.description
        ? agentText(shown.descriptionText, shown.description, shown.provider)
        : "";
      const plan = planOf(shown);
      const planApproval = shown.kind === "plan" && Boolean(plan);
      const detail = shown.detail ?? {
        type: "unknown",
        input: shown.input ?? null,
        output: null,
      };
      const path = planApproval ? undefined : fileOf(detail);
      const file = () => (path ? stripCwdPrefix(path, props().cwd) : undefined);
      const summary = description.trim();
      const repeatsDetail = !planApproval && summary && detailRepeatsText(detail, summary);
      const foldedRaw =
        shown.kind === "unsupported" && (detail.type === "unknown" || detail.type === "plain_text");
      const describe = () =>
        summary &&
        (!repeatsDetail || foldedRaw) &&
        summary !== plan?.trim() &&
        summary !== path?.trim() &&
        summary !== file()?.trim() ? (
          <span class="text-ui text-muted-foreground">{description}</span>
        ) : null;
      const actions = buttons(shown);
      return (
        <PromptCard
          kind="approval"
          title={title}
          failed={failed}
          actions={actions}
          foldable={planApproval}
          testID={
            shown.kind === "unsupported"
              ? "unsupported-request"
              : planApproval
                ? "permission-plan-card"
                : undefined
          }
        >
          {describe}
          {planApproval && plan ? (
            PromptMarkdown(() => ({ text: plan, links: links() }))
          ) : (
            <>
              {plan
                ? PlanCard(() => ({
                    title: text("agentStream.permission.proposedPlan"),
                    text: plan,
                    testID: "permission-plan-card",
                    flush: true,
                    links: links(),
                  }))
                : null}
              {detail.type === "plan" ? null : (
                <ApprovalDetails
                  request={shown}
                  detail={detail}
                  file={file}
                  omitRaw={foldedRaw && repeatsDetail ? summary : undefined}
                />
              )}
            </>
          )}
        </PromptCard>
      );
    });
  };
}

function ApprovalDetails(props: {
  request: AgentPermissionRequest;
  detail: ToolCallDetail;
  file: Accessor<string | undefined>;
  omitRaw?: string;
}): Child {
  const { request, detail, file } = props;
  const label = text("agentStream.prompt.details");
  if (request.kind === "unsupported" && request.detail?.type === "plain_text") {
    const raw = request.detail.text ?? "";
    const truncatedAt = request.metadata?.truncated === true ? raw.length : undefined;
    if (props.omitRaw)
      return truncatedAt === undefined ? null : RawCopy(() => ({ text: "", truncatedAt }));
    return raw ? (
      <PromptDetails title={label}>
        {RawCopy(() => ({
          text: raw,
          truncatedAt,
          maxHeight: 200,
        }))}
      </PromptDetails>
    ) : null;
  }

  if (detail.type === "unknown") {
    const shown = props.omitRaw ? distinctUnknownDetail(detail, props.omitRaw) : detail;
    if (!hasMeaningfulToolCallDetail(shown)) return null;
    return (
      <PromptDetails title={label} open={request.kind !== "unsupported"}>
        {CallDetails(() => ({ detail: shown, maxHeight: 200 }))}
      </PromptDetails>
    );
  }
  if (detail.type === "shell") {
    const command = detail.command.trimEnd();
    const output = detail.output?.trimStart();
    return ScrollableCodeSurface(() => ({
      text: output ? `${command}\n\n${output}` : command,
      fill: "surface2",
      maxHeight: 200,
    }));
  }
  return [
    () =>
      file() ? (
        <span
          data-testid="permission-request-file"
          class="select-text text-ui text-muted-foreground [overflow-wrap:anywhere]"
        >
          {file}
        </span>
      ) : null,
    CallDetails(() => ({ detail, maxHeight: 200 })),
  ];
}

/**
 * A choice that takes the user's words, as the terminal's "No" does: a field for them beside its
 * button, on a line of its own. Enter in the field, outside an IME composition and without Shift,
 * chooses it. The words may stay blank.
 */
function WordedChoice(props: {
  placeholder: string;
  disabled: Accessor<boolean>;
  /** The words given before the card was drawn again. */
  written: string;
  write(said: string): void;
  submit(): void;
  button: Child;
}): Child {
  let composing = false;
  return (
    <div class={() => cn("flex w-full gap-2", isNarrowWindow() ? "flex-col" : "items-center")}>
      <Input
        ref={(element: HTMLInputElement) => {
          element.value = props.written;
        }}
        aria-label={props.placeholder}
        placeholder={props.placeholder}
        disabled={props.disabled}
        class="flex-1"
        onInput={(event) => props.write(event.currentTarget.value)}
        onCompositionStart={() => {
          composing = true;
        }}
        onCompositionEnd={(event) => {
          composing = false;
          props.write(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key !== "Enter" || event.shiftKey || event.defaultPrevented) return;
          if (composing || isComposingKey(event)) return;
          event.preventDefault();
          props.submit();
        }}
      />
      {props.button}
    </div>
  );
}
