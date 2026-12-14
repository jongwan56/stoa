import type { AnswerPosition } from "@stoa/agent-core/revealed-text";
import { type Accessor, createContext } from "@stoa/view";

export const AnswerPositionContext = createContext<Accessor<AnswerPosition>>(
  () => "visible",
  "answer-position",
);
