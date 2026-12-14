import { z } from "zod";

/**
 * The questions an agent asks through the Host (Claude's `AskUserQuestion` and its kin), as the
 * question card reads them, and the answers the card hands back in the request's `answers`.
 */

/** A text the Host may leave out; anything but a string counts as left out. */
const maybeText = z.string().optional().catch(undefined);
/** A switch the Host turns on only with `true`. */
const onlyTrue = z
  .unknown()
  .optional()
  .transform((value) => value === true);

const wireQuestion = z.object({
  id: maybeText,
  question: z.string(),
  header: z.string(),
  options: z.array(
    z.object({ label: z.string(), value: maybeText, description: maybeText, preview: maybeText }),
  ),
  multiSelect: onlyTrue,
  allowOther: onlyTrue,
  isOther: onlyTrue,
  allowEmpty: onlyTrue,
  placeholder: maybeText,
  dismissLabel: maybeText,
});

export interface QuestionChoice {
  label: string;
  /** Wire value returned to structured backends (such as ACP elicitation); defaults to `label`. */
  value?: string;
  /** Markdown under the label. */
  description?: string;
  /** Text shown as code under the label, such as the layout the choice would make. */
  preview?: string;
}

export interface Question {
  /** Optional wire identifier (such as an ACP elicitation schema property key). */
  id?: string;
  /** What is asked, in Markdown. */
  question: string;
  /** The short name the question goes by: its tab, and its key in the answers. */
  header: string;
  options: QuestionChoice[];
  /** Several choices may be picked; otherwise one. */
  multiSelect: boolean;
  /** The question takes written words: beside its choices, or as its only answer. */
  writable: boolean;
  /** It counts as answered without a choice or words. */
  allowEmpty: boolean;
  placeholder?: string;
  /** What the card calls declining the questions. */
  dismissLabel?: string;
}

export interface StructuredQuestionResponse {
  selected: string[];
  written?: string;
}

const RECOMMENDED_PREFIX = /^\(recommended\)\s+/i;

/** Splits a leading `(Recommended) ` tag from a choice label for display as a badge. */
export function parseRecommendedLabel(label: string): { text: string; recommended: boolean } {
  const match = RECOMMENDED_PREFIX.exec(label);
  if (!match) return { text: label, recommended: false };
  const stripped = label.slice(match[0].length);
  return stripped.trim()
    ? { text: stripped, recommended: true }
    : { text: label, recommended: false };
}

/** What the user gave one question: the choices picked, in the order picked, and the words. */
export interface QuestionAnswer {
  picked: readonly number[];
  written: string;
}

export const unanswered: QuestionAnswer = { picked: [], written: "" };

/** The questions a request's input asks, or null when it asks none the card can show. */
export function readQuestions(input: unknown): Question[] | null {
  const read = z.object({ questions: z.array(wireQuestion).nonempty() }).safeParse(input);
  if (!read.success) return null;
  return read.data.questions.map(({ allowOther, isOther, ...question }) => ({
    ...(question.id !== undefined ? { id: question.id } : {}),
    question: question.question,
    header: question.header,
    options: question.options.map(({ value, ...option }) => ({
      ...option,
      ...(value !== undefined ? { value } : {}),
    })),
    multiSelect: question.multiSelect,
    writable: allowOther || isOther || question.options.length === 0,
    allowEmpty: question.allowEmpty,
    placeholder: question.placeholder,
    dismissLabel: question.dismissLabel,
  }));
}

/** The labels of the picked choices that exist, in the order they were picked. */
function pickedLabels(question: Question, answer: QuestionAnswer): string[] {
  return answer.picked.flatMap((index) => question.options[index]?.label ?? []);
}

/** The wire values (or labels) of the picked choices that exist, in the order they were picked. */
function pickedValues(question: Question, answer: QuestionAnswer): string[] {
  return answer.picked.flatMap((index) => {
    const choice = question.options[index];
    return choice ? [choice.value ?? choice.label] : [];
  });
}

/** The words the answer adds: what was written, trimmed, on a question that takes words. */
function writtenWords(question: Question, answer: QuestionAnswer): string {
  return question.writable ? answer.written.trim() : "";
}

export function isAnswered(question: Question, answer: QuestionAnswer = unanswered): boolean {
  if (pickedLabels(question, answer).length > 0) return true;
  if (!question.writable) return false;
  return question.allowEmpty || writtenWords(question, answer) !== "";
}

/**
 * Picks or unpicks a choice. A question of one answer keeps only that choice and drops what was
 * written, as the written words were the other way to answer it.
 */
export function pickChoice(question: Question, answer: QuestionAnswer, option: number) {
  const had = answer.picked.includes(option);
  if (question.multiSelect) {
    const picked = had
      ? answer.picked.filter((index) => index !== option)
      : [...answer.picked, option];
    return { ...answer, picked };
  }
  return { picked: had ? [] : [option], written: "" };
}

/** Takes written words. On a question of one answer, words replace the picked choice. */
export function writeAnswer(question: Question, answer: QuestionAnswer, written: string) {
  if (written === answer.written) return answer;
  const replaces = !question.multiSelect && written !== "";
  return { picked: replaces ? [] : answer.picked, written };
}

/**
 * The answers the agent receives, by question header: the picked labels and the written words,
 * joined with ", ". On a question of one answer, written words stand alone. A question left blank
 * is left out, unless it has no choices and may stay blank: then it answers "".
 */
export function answersOf(
  questions: readonly Question[],
  answers: readonly (QuestionAnswer | undefined)[],
): Record<string, string> {
  const result: Record<string, string> = {};
  questions.forEach((question, index) => {
    const answer = answers[index] ?? unanswered;
    const words = writtenWords(question, answer);
    let parts = pickedLabels(question, answer);
    if (words) parts = question.multiSelect ? [...parts, words] : [words];
    const blankAnswer = question.options.length === 0 && question.allowEmpty;
    if (parts.length > 0 || blankAnswer) result[question.header] = parts.join(", ");
  });
  return result;
}

/**
 * Lossless per-question answers keyed by `question.id` (falling back to `header`), preserving
 * option wire values separately from free-form text even when option labels contain commas.
 */
export function responsesOf(
  questions: readonly Question[],
  answers: readonly (QuestionAnswer | undefined)[],
): Record<string, StructuredQuestionResponse> {
  const result: Record<string, StructuredQuestionResponse> = {};
  questions.forEach((question, index) => {
    const answer = answers[index] ?? unanswered;
    const words = writtenWords(question, answer);
    const selected = pickedValues(question, answer);
    const key = question.id ?? question.header;
    if (selected.length > 0 || words) {
      result[key] = words ? { selected, written: words } : { selected };
    } else if (question.options.length === 0 && question.allowEmpty) {
      result[key] = { selected: [], written: "" };
    }
  });
  return result;
}

/** Declining questions that may all stay blank, and have no choices, answers them blank instead. */
export function dismissAnswersBlank(questions: readonly Question[]): boolean {
  return (
    questions.length > 0 &&
    questions.every((question) => question.allowEmpty && question.options.length === 0)
  );
}

/** The first name a question gives declining, or `fallback`. */
export function dismissLabelOf(questions: readonly Question[], fallback: string): string {
  return questions.find((question) => question.dismissLabel)?.dismissLabel ?? fallback;
}
