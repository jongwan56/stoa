import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import {
  answersOf,
  dismissAnswersBlank,
  dismissLabelOf,
  isAnswered,
  parseRecommendedLabel,
  pickChoice,
  type Question,
  type QuestionAnswer,
  type QuestionChoice,
  responsesOf,
  unanswered,
  writeAnswer,
} from "@stoa/agent-core/question-form";
import type { AgentPermissionResponse } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, effect, For, signal, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button as StoaButton } from "@/ui/button";
import { buttonVariants } from "@/ui/button-variants";
import { Check, X } from "@/ui/icons";
import { Input } from "@/ui/input";
import { uniqueId } from "@/ui/popup";
import { ScrollableCodeSurface } from "../code/scrollable-code-surface";
import { pressHandlers } from "../controls/button";
import { PromptCard } from "./prompt-card";
import { type PromptLinks, PromptMarkdown } from "./prompt-markdown";
import { ReplyButton } from "./reply-button";

export interface QuestionFormProps {
  title: string;
  questions: Question[];
  /** The request's input, which the answers are added to. */
  input: Record<string, unknown> | undefined;
  /** The answer is on its way to the Host. */
  responding: boolean;
  /** The Host did not take the answer. */
  failed: boolean;
  respond(response: AgentPermissionResponse): void;
  links: PromptLinks;
}

/**
 * The questions an agent asks, one at a time on a filled card. Several questions get a tab each,
 * named by its header and checked once answered. A question's choices are a radio group (one
 * answer) or checkboxes (several); a question that takes words has a field for them. Enter in the
 * field, outside an IME composition and without Shift, moves on like the primary button: to the
 * next question, or on the last to submitting every answer. Dismissing declines the questions, or
 * answers them blank when every one may stay blank.
 */
export function QuestionFormCard(props: Accessor<QuestionFormProps>): Child {
  const questions = computed(() => props().questions);
  const responding = computed(() => props().responding);
  const page = signal(0);
  const answers = signal<readonly QuestionAnswer[]>([]);
  const sentBy = signal<"submit" | "dismiss" | null>(null);

  const shown = computed(() => Math.min(page(), questions().length - 1));
  const answered = computed(() =>
    questions().map((question, index) => isAnswered(question, answers()[index])),
  );
  const last = computed(() => shown() === questions().length - 1);
  const blocked = computed(
    () => responding() || (last() ? !answered().every(Boolean) : answered()[shown()] !== true),
  );

  const change = (index: number, next: (answer: QuestionAnswer) => QuestionAnswer) =>
    answers.update((all) => {
      const before = all[index] ?? unanswered;
      const after = next(before);
      if (after === before) return all;
      const copy = [...all];
      copy[index] = after;
      return copy;
    });

  const answer = () => {
    const { input, respond } = untrack(props);
    const list = untrack(questions);
    const current = untrack(answers);
    const updatedInput: Record<string, unknown> = { ...input, answers: answersOf(list, current) };
    if (input?.structured === true) {
      updatedInput.responses = responsesOf(list, current);
    }
    respond({ behavior: "allow", updatedInput });
  };
  const proceed = () => {
    if (untrack(blocked)) return;
    if (!untrack(last)) {
      page.set(untrack(shown) + 1);
      return;
    }
    sentBy.set("submit");
    answer();
  };
  const dismiss = () => {
    if (untrack(responding)) return;
    sentBy.set("dismiss");
    if (dismissAnswersBlank(untrack(questions))) answer();
    else untrack(props).respond({ behavior: "deny", message: "Dismissed by user" });
  };

  const links = () => props().links;
  const dismissLabel = computed(() => dismissLabelOf(questions(), text("common.actions.dismiss")));
  const proceedLabel = computed(() =>
    text(last() ? "message.question.submit" : "message.question.next"),
  );

  const hasTabs = computed(() => questions().length > 1);
  const id = uniqueId("agent-question");
  const tabId = (index: number) => `${id}-tab-${index}`;
  const panelId = (index: number) => `${id}-panel-${index}`;
  const moveTab = (event: KeyboardEvent) => {
    if (untrack(responding) || event.altKey || event.ctrlKey || event.metaKey) return;
    const tabs = (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(
      '[role="tab"]',
    );
    const current = untrack(shown);
    const last = tabs.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = current === 0 ? last : current - 1;
        break;
      case "ArrowRight":
        next = current === last ? 0 : current + 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    page.set(next);
    tabs[next]?.focus();
  };

  const questionContent = (): Child => [
    <div class="flex flex-1 flex-col gap-1 px-3 pb-1">
      <div data-testid="question-form-current-question" class="min-w-0 flex-1">
        {PromptMarkdown(() => ({
          text: questions()[shown()]?.question ?? "",
          compact: true,
          links: links(),
        }))}
      </div>
      {() =>
        questions()[shown()]?.multiSelect ? (
          <span
            data-testid="question-form-multi-select-hint"
            class="text-meta text-muted-foreground"
          >
            {text("message.question.multiSelectHint")}
          </span>
        ) : null
      }
    </div>,
    () => {
      // Each question draws its choices and field afresh, the field holding its words so far.
      const index = shown();
      const question = questions()[index];
      if (!question) return null;
      return untrack(() => (
        <QuestionAnswers
          question={question}
          answer={() => answers()[index] ?? unanswered}
          disabled={responding}
          links={links}
          pick={(option) => change(index, (current) => pickChoice(question, current, option))}
          write={(words) => change(index, (current) => writeAnswer(question, current, words))}
          proceed={proceed}
        />
      ));
    },
  ];

  return (
    <PromptCard
      title={untrack(props).title}
      kind="question"
      failed={() => props().failed}
      testID="question-form-card"
      actions={
        <>
          <ReplyButton
            variant="outline"
            icon={X}
            label={dismissLabel}
            busy={() => responding() && sentBy() === "dismiss"}
            disabled={responding}
            testID="question-form-dismiss"
            onPress={dismiss}
          />
          <ReplyButton
            variant="default"
            icon={Check}
            label={proceedLabel}
            busy={() => responding() && sentBy() === "submit"}
            disabled={blocked}
            testID="question-form-primary-action"
            onPress={proceed}
          />
        </>
      }
    >
      {() =>
        hasTabs() ? (
          <div
            role="tablist"
            aria-label={text("message.question.tablist")}
            onKeyDown={moveTab}
            data-testid="question-form-question-nav"
            class="flex flex-wrap items-center gap-1 px-3"
          >
            <For each={questions} keyBy={(question, index) => `${index}:${question.header}`}>
              {(question, index) => (
                <QuestionTab
                  id={() => tabId(index())}
                  panelId={() => panelId(index())}
                  header={() => question().header}
                  position={index}
                  total={() => questions().length}
                  selected={() => index() === shown()}
                  answered={() => answered()[index()] === true}
                  disabled={responding}
                  select={() => page.set(untrack(index))}
                />
              )}
            </For>
          </div>
        ) : null
      }
      {() =>
        hasTabs() ? (
          <For each={questions} keyBy={(question, index) => `${index}:${question.header}`}>
            {(_question, index) => (
              <div
                role="tabpanel"
                id={() => panelId(index())}
                aria-labelledby={() => tabId(index())}
                hidden={() => index() !== shown()}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Tab reaches the panel to read its question before the answers.
                tabIndex={0}
              >
                {() =>
                  index() === shown() ? (
                    <div class="flex flex-col gap-3">{questionContent()}</div>
                  ) : null
                }
              </div>
            )}
          </For>
        ) : (
          questionContent()
        )
      }
    </PromptCard>
  );
}

function QuestionTab(props: {
  id: Accessor<string>;
  panelId: Accessor<string>;
  header: Accessor<string>;
  position: Accessor<number>;
  total: Accessor<number>;
  selected: Accessor<boolean>;
  answered: Accessor<boolean>;
  disabled: Accessor<boolean>;
  select(): void;
}): Child {
  return (
    <StoaButton
      {...pressHandlers({ onPress: props.select })}
      role="tab"
      id={props.id}
      aria-controls={props.panelId}
      tabIndex={() => (props.selected() ? 0 : -1)}
      variant="secondary"
      size="sm"
      aria-selected={() => (props.selected() ? "true" : "false")}
      aria-label={() =>
        text("message.question.tab", { index: props.position() + 1, total: props.total() })
      }
      data-testid={() => `question-form-question-nav-${props.position() + 1}`}
      disabled={props.disabled}
      class={() =>
        cn(
          "max-w-full font-normal",
          props.selected() ? "bg-interactive-selected text-foreground" : "text-muted-foreground",
        )
      }
    >
      {() => (props.answered() ? <Check /> : null)}
      <span class="min-w-0 truncate">{props.header}</span>
    </StoaButton>
  );
}

/** A question's choices and its field for words, when it takes words. */
function QuestionAnswers(props: {
  question: Question;
  answer: Accessor<QuestionAnswer>;
  disabled: Accessor<boolean>;
  links: Accessor<PromptLinks>;
  pick(option: number): void;
  write(words: string): void;
  proceed(): void;
}): Child {
  const { question } = props;
  const multiple = question.multiSelect;
  const group = multiple
    ? { role: "group" }
    : { role: "radiogroup", "aria-label": question.question };
  return (
    <div class="flex flex-col gap-2">
      {question.options.length > 0 ? (
        <div {...group} class="flex flex-col gap-1">
          {question.options.map((choice, index) => (
            <Choice
              choice={choice}
              index={index}
              multiple={multiple}
              checked={() => props.answer().picked.includes(index)}
              disabled={props.disabled}
              links={props.links}
              pick={() => props.pick(index)}
            />
          ))}
        </div>
      ) : null}
      {question.writable ? (
        <Words
          question={question}
          written={() => props.answer().written}
          readOnly={props.disabled}
          write={props.write}
          proceed={props.proceed}
        />
      ) : null}
    </div>
  );
}

const CHOICE_CLASS =
  "h-auto touch:min-h-(--size-touch-target) w-full justify-start rounded-sm px-3 py-2 text-left text-ui font-normal whitespace-normal hover:bg-interactive-selected active:bg-interactive-selected active:opacity-90";

/**
 * One choice: a ghost row, checked with the selected fill, holding a radio mark or a checkbox, its
 * label and description in Markdown and the code card of its preview. A press on a link inside it,
 * or the second press of a double click (which selects words), leaves it as it was. Enter picks
 * it, as does Space once released.
 */
function Choice(props: {
  choice: QuestionChoice;
  index: number;
  multiple: boolean;
  checked: Accessor<boolean>;
  disabled: Accessor<boolean>;
  links: Accessor<PromptLinks>;
  pick(): void;
}): Child {
  const { choice, index, multiple, checked, disabled } = props;
  const parsed = parseRecommendedLabel(choice.label);
  let lastPointerType = "";
  const press = pressHandlers({
    onPress(event) {
      const click = event as MouseEvent;
      if (
        (click.detail > 1 && lastPointerType !== "touch") ||
        (click.target as Element | null)?.closest("a")
      ) {
        return;
      }
      props.pick();
    },
  });
  const own = (event: KeyboardEvent) => event.target === event.currentTarget && !untrack(disabled);
  return (
    // A native radio or checkbox cannot hold Markdown and a code card; the row is one by its role.
    // biome-ignore lint/a11y/noStaticElementInteractions: its role is a radio or a checkbox.
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: its role is a radio or a checkbox.
    <div
      role={multiple ? "checkbox" : "radio"}
      aria-checked={() => (checked() ? "true" : "false")}
      aria-label={choice.label}
      aria-disabled={() => (disabled() ? "true" : undefined)}
      data-disabled={() => (disabled() ? "" : undefined)}
      tabIndex={() => (disabled() ? -1 : 0)}
      data-slot="button"
      data-variant="ghost"
      data-size="default"
      class={() =>
        cn(
          buttonVariants({ variant: "ghost", size: "default" }),
          CHOICE_CLASS,
          checked() && "bg-interactive-selected",
        )
      }
      onPointerDown={(event) => {
        lastPointerType = event.pointerType;
      }}
      onClick={(event) => {
        if (untrack(disabled)) {
          event.preventDefault();
          return;
        }
        press.onClick(event);
      }}
      onKeyDown={(event) => {
        if (untrack(disabled)) return;
        press.onKeyDown(event);
        if (!own(event) || event.defaultPrevented) return;
        if (event.key === "Enter") {
          event.preventDefault();
          props.pick();
        } else if (event.key === " ") event.preventDefault();
      }}
      onKeyUp={(event) => {
        if (own(event) && event.key === " " && !event.defaultPrevented) props.pick();
      }}
      onPointerEnter={press.onPointerEnter}
      onPointerLeave={press.onPointerLeave}
    >
      <div class="grid min-w-0 flex-1 grid-cols-[auto_auto_minmax(0,1fr)] items-start gap-2">
        <span class="flex h-(--text-ui--line-height) items-center">
          <span
            class={() =>
              cn(
                "grid size-[18px] place-items-center border",
                multiple ? "rounded-sm" : "rounded-full",
                checked() ? "border-primary" : "border-muted-foreground",
                checked() && multiple && "bg-primary",
              )
            }
          >
            {() =>
              !checked() ? null : multiple ? (
                <Check size={12} class="text-primary-foreground" />
              ) : (
                <span class="size-2 rounded-full bg-primary" />
              )
            }
          </span>
        </span>
        <span
          data-testid="question-form-option-number"
          class="flex h-(--text-ui--line-height) items-center text-meta tabular-nums text-muted-foreground"
        >
          {index + 1}.
        </span>
        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-2">
            {parsed.recommended ? (
              <span
                data-testid="question-form-recommended-badge"
                class="inline-flex h-5 shrink-0 items-center rounded-sm bg-primary/10 px-2 text-meta font-medium text-primary"
              >
                {text("message.question.recommended")}
              </span>
            ) : null}
            <div class="min-w-0 flex-1">
              {PromptMarkdown(() => ({
                text: parsed.text,
                compact: true,
                muted: !checked(),
                selectable: false,
                links: props.links(),
              }))}
            </div>
          </div>
          {choice.description ? (
            <div data-testid="question-form-option-description">
              {PromptMarkdown(() => ({
                text: choice.description ?? "",
                compact: true,
                muted: true,
                links: props.links(),
              }))}
            </div>
          ) : null}
          {choice.preview
            ? ScrollableCodeSurface(() => ({
                text: choice.preview ?? "",
                fill: "surface0",
                maxHeight: 240,
                horizontal: false,
                selectable: false,
                testID: "question-form-option-preview",
              }))
            : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The field for a question's words. It holds what is typed: the words are taken as they change,
 * but only once an IME composition ends. Its keys stay inside it, and Enter moves on as said above.
 */
function Words(props: {
  question: Question;
  written: Accessor<string>;
  readOnly: Accessor<boolean>;
  write(words: string): void;
  proceed(): void;
}): Child {
  const { question } = props;
  let composing = false;
  let field: HTMLInputElement | undefined;
  const placeholder =
    question.placeholder ??
    text(
      question.options.length > 0
        ? "message.question.otherPlaceholder"
        : "message.question.answerPlaceholder",
    );
  // The field keeps what is typed; it follows the answer only when the answer changes otherwise,
  // as picking a choice of a one-answer question clears the words.
  effect(() => {
    const words = props.written();
    if (field && !composing && field.value !== words) field.value = words;
  });
  return (
    <Input
      ref={(element) => {
        field = element;
        element.value = untrack(props.written);
      }}
      aria-label={question.question}
      placeholder={placeholder}
      readOnly={props.readOnly}
      onInput={(event) => {
        if (!composing) props.write(event.currentTarget.value);
      }}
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
        props.proceed();
      }}
    />
  );
}
