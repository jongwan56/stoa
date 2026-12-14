import {
  answersOf,
  dismissAnswersBlank,
  dismissLabelOf,
  isAnswered,
  parseRecommendedLabel,
  pickChoice,
  type Question,
  type QuestionAnswer,
  readQuestions,
  responsesOf,
  unanswered,
  writeAnswer,
} from "@stoa/agent-core/question-form";
import { describe, expect, test } from "vitest";

/** The one question of a Host request whose question has `fields` beside its defaults. */
function ask(fields: Record<string, unknown> = {}): Question {
  const questions = readQuestions({
    questions: [
      {
        question: "Which deploy target?",
        header: "Target",
        options: [{ label: "Staging" }, { label: "Production" }, { label: "Both" }],
        ...fields,
      },
    ],
  });
  if (questions?.length !== 1) throw new Error("The fixture asks one question");
  return questions[0] as Question;
}

const answer = (picked: number[], written = ""): QuestionAnswer => ({ picked, written });

describe("reading a request's questions", () => {
  test("takes a request without questions as none to show", () => {
    expect(readQuestions({ questions: [] })).toBeNull();
    expect(readQuestions({ plan: "- step" })).toBeNull();
    expect(readQuestions({ questions: [{ header: "Target", options: [] }] })).toBeNull();
  });

  test("keeps each choice's description and preview, and drops texts that are not text", () => {
    const question = ask({
      options: [
        { label: "Table", description: "One row per host", preview: "| a | b |" },
        { label: "List", description: 4 },
      ],
      placeholder: ["not text"],
    });
    expect(question.options).toEqual([
      { label: "Table", description: "One row per host", preview: "| a | b |" },
      { label: "List", description: undefined, preview: undefined },
    ]);
    expect(question.placeholder).toBeUndefined();
  });

  test.each([
    [{}, false],
    [{ allowOther: true }, true],
    [{ isOther: true }, true],
    [{ allowOther: "yes" }, false],
    [{ options: [] }, true],
  ])("a question with %j takes written words: %s", (fields, writable) => {
    expect(ask(fields).writable).toBe(writable);
  });
});

describe("whether a question is answered", () => {
  test("a choice answers it; words alone answer only a question that takes them", () => {
    const closed = ask();
    expect(isAnswered(closed)).toBe(false);
    expect(isAnswered(closed, answer([], "Canary"))).toBe(false);
    expect(isAnswered(closed, answer([9]))).toBe(false);
    expect(isAnswered(closed, answer([1]))).toBe(true);
    const open = ask({ allowOther: true });
    expect(isAnswered(open, answer([], "  "))).toBe(false);
    expect(isAnswered(open, answer([], "Canary"))).toBe(true);
  });

  test("a question that may stay blank is answered as it comes", () => {
    expect(isAnswered(ask({ options: [], allowEmpty: true }))).toBe(true);
  });
});

describe("picking and writing", () => {
  test("one answer: a choice replaces the other and the words; pressing it again drops it", () => {
    const question = ask({ allowOther: true });
    const staging = pickChoice(question, answer([], "Canary"), 0);
    expect(staging).toEqual(answer([0]));
    expect(pickChoice(question, staging, 2)).toEqual(answer([2]));
    expect(pickChoice(question, staging, 0)).toEqual(answer([]));
  });

  test("one answer: words replace the choice, and clearing them leaves nothing picked", () => {
    const question = ask({ allowOther: true });
    const written = writeAnswer(question, answer([1]), "Canary");
    expect(written).toEqual(answer([], "Canary"));
    expect(writeAnswer(question, answer([1]), "")).toEqual(answer([1]));
  });

  test("several answers: choices toggle in the order picked, and words stay beside them", () => {
    const question = ask({ multiSelect: true, allowOther: true });
    let current = writeAnswer(question, unanswered, "Canary");
    current = pickChoice(question, current, 2);
    current = pickChoice(question, current, 0);
    expect(current).toEqual(answer([2, 0], "Canary"));
    expect(pickChoice(question, current, 2)).toEqual(answer([0], "Canary"));
  });

  test("the same words leave the answer as it was", () => {
    const question = ask({ allowOther: true });
    const current = answer([], "Canary");
    expect(writeAnswer(question, current, "Canary")).toBe(current);
  });
});

describe("the answers the agent receives", () => {
  test("are the picked labels by header, in the order picked", () => {
    const questions = [ask({ multiSelect: true }), { ...ask(), header: "Region" }];
    expect(answersOf(questions, [answer([2, 0]), answer([1])])).toEqual({
      Target: "Both, Staging",
      Region: "Production",
    });
  });

  test.each([
    [true, [0], " Canary ", "Staging, Canary"],
    [true, [0], "", "Staging"],
    [false, [0], " Canary ", "Canary"],
  ])("multiSelect %s with %j and %j answers %j", (multiSelect, picked, written, expected) => {
    const question = ask({ multiSelect, allowOther: true });
    expect(answersOf([question], [answer(picked, written)])).toEqual({ Target: expected });
  });

  test("leave out words on a question that does not take them", () => {
    expect(answersOf([ask()], [answer([1], "Canary")])).toEqual({ Target: "Production" });
  });

  test("leave out an unanswered question, unless it has no choices and may stay blank", () => {
    expect(answersOf([ask({ allowOther: true, allowEmpty: true })], [])).toEqual({});
    expect(answersOf([ask({ options: [], allowEmpty: true })], [])).toEqual({ Target: "" });
  });
});

describe("declining", () => {
  test("answers blank only when every question has no choices and may stay blank", () => {
    const blank = ask({ options: [], allowEmpty: true });
    expect(dismissAnswersBlank([blank])).toBe(true);
    expect(dismissAnswersBlank([blank, ask({ allowEmpty: true })])).toBe(false);
    expect(dismissAnswersBlank([])).toBe(false);
  });

  test("goes by the first name a question gives it", () => {
    const named = ask({ dismissLabel: "Skip notes" });
    expect(dismissLabelOf([ask(), named], "Dismiss")).toBe("Skip notes");
    expect(dismissLabelOf([ask()], "Dismiss")).toBe("Dismiss");
  });
});

describe("structured ACP elicitation answers and recommended labels", () => {
  test("parses a leading (Recommended) prefix without losing the original label", () => {
    expect(parseRecommendedLabel("(Recommended) Blackout only")).toEqual({
      text: "Blackout only",
      recommended: true,
    });
    expect(parseRecommendedLabel("(recommended) Lowercase")).toEqual({
      text: "Lowercase",
      recommended: true,
    });
    expect(parseRecommendedLabel("Plain option")).toEqual({
      text: "Plain option",
      recommended: false,
    });
    expect(parseRecommendedLabel("(Recommended)   ")).toEqual({
      text: "(Recommended)   ",
      recommended: false,
    });
  });

  test("preserves wire option values separately from free-form text even with commas", () => {
    const questions = readQuestions({
      questions: [
        {
          id: "q1",
          header: "1",
          question: "Scope?",
          allowOther: true,
          options: [
            { label: "(Recommended) Blackout, gamma 0", value: "1" },
            { label: "Away mode", value: "2" },
          ],
        },
        {
          id: "q2",
          header: "2",
          question: "Triggers?",
          multiSelect: true,
          allowOther: true,
          options: [
            { label: "Menu bar, status", value: "1" },
            { label: "CLI", value: "2" },
          ],
        },
      ],
    });
    if (!questions) throw new Error("expected parsed questions");
    expect(responsesOf(questions, [answer([0]), answer([0, 1], "  shortcut  ")])).toEqual({
      q1: { selected: ["1"] },
      q2: { selected: ["1", "2"], written: "shortcut" },
    });
  });
});
