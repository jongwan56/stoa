import {
  HISTORY_PAGE_ROWS,
  newestPage,
  pageAround,
  pageBefore,
} from "@stoa/agent-core/native-history-plan";
import { expect, test } from "vitest";

const epoch = "reopened-session";

test("every page the Pane asks for holds whole turns, a page's worth of rows", () => {
  for (const page of [
    newestPage(),
    pageBefore({ epoch, seq: 225 }),
    pageAround({ epoch, seq: 83 }),
  ])
    expect(page).toMatchObject({ wholeTurns: true, limit: HISTORY_PAGE_ROWS });
});

test("the newest page names no row; an older page reads back from the oldest row held", () => {
  expect(newestPage()).toEqual({ direction: "tail", limit: HISTORY_PAGE_ROWS, wholeTurns: true });
  expect(pageBefore({ epoch, seq: 225 })).toMatchObject({
    direction: "before",
    cursor: { epoch, seq: 225 },
  });
});

test("a jump to a prompt reads half a page past it and keeps the rows the Pane holds", () => {
  expect(pageAround({ epoch, seq: 83 })).toMatchObject({
    direction: "before",
    cursor: { epoch, seq: 83 + HISTORY_PAGE_ROWS / 2 + 1 },
    mergeWindow: true,
  });
});
