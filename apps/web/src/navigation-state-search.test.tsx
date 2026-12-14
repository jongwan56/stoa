// @vitest-environment jsdom
// The sidebar's search over the open Workspaces, Tabs and Panes.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import { act } from "./test-support/act";
import {
  container,
  controlSocket,
  installAppHarness,
  required,
  until,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

const rail = () => required(container.querySelector<HTMLElement>("aside.workspace-sidebar"));
const field = () =>
  required(rail().querySelector<HTMLInputElement>('[aria-label="열린 항목 검색"]'));
const rows = () => [...rail().querySelectorAll<HTMLButtonElement>("[data-search-row]")];
const names = () => rows().map((row) => row.getAttribute("aria-label"));
/** The rows under one of the two result lists: those holding every word, or only some. */
const listed = (list: "검색 결과" | "일부 단어만 일치") =>
  [...rail().querySelectorAll(`ul[aria-label="${list}"] [data-search-row]`)].map((row) =>
    row.getAttribute("aria-label"),
  );
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const key = (target: HTMLElement, name: string) =>
  act(async () =>
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    ),
  );

async function describe() {
  Object.assign(api, {
    identities: vi.fn(async () => [
      {
        id: "t2",
        revision: 0,
        title: "인그레스 전환",
        description: "ingress-nginx 취약점을 고치고 Gateway로 옮긴다",
      },
      { id: "p3", revision: 0, title: "메일 정리", description: "안 읽은 메일을 읽음 처리" },
    ]),
  });
  await act(async () => controlSocket().receive({ type: "identitiesChanged" }));
  await until(() => rail().textContent?.includes("인그레스 전환") ?? false);
}

test("a query lists what it finds in place of the tree and Escape brings the tree back", async () => {
  await describe();
  const tree = required(rail().querySelector<HTMLElement>("nav.workspace-list"));
  expect(rows()).toHaveLength(0);
  expect(tree.classList.contains("hidden")).toBe(false);

  // A Workspace's name finds the Workspace first, then what it holds.
  await type("workspace");
  expect(names()).toEqual([
    "Workspace A 열기",
    "Workspace B 열기",
    "Tab 1 열기",
    "인그레스 전환 열기",
    "Tab 3 열기",
  ]);
  expect(tree.classList.contains("hidden")).toBe(true);

  await type("없는 이름");
  expect(rows()).toHaveLength(0);
  expect(
    [...rail().querySelectorAll('[role="status"]')].map((status) => status.textContent),
  ).toContain("검색 결과가 없습니다");

  await key(field(), "Escape");
  expect(field().value).toBe("");
  expect(tree.classList.contains("hidden")).toBe(false);
});

test("a description finds its Tab and the row shows the text it was found in", async () => {
  await describe();
  await type("gateway");
  expect(names()).toEqual(["인그레스 전환 열기"]);
  const evidence = required(rows()[0]?.querySelector<HTMLElement>("[data-search-evidence]"));
  expect(evidence.dataset.searchEvidence).toBe("summary");
  expect(evidence.querySelector("mark")?.textContent).toBe("Gateway");

  // Words may be found in different places: the title, the description and the Workspace.
  await type("인글 취약점 workspace");
  expect(names()).toEqual(["인그레스 전환 열기"]);
  expect([...required(rows()[0]).querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(
    ["인그레", "Workspace", "취약점"],
  );
  // A Tab with one Pane answers to its Pane's name, description and agent as well.
  await type("codex 메일");
  expect(listed("검색 결과")).toEqual(["Tab 3 열기"]);
  // What holds only one of the two words follows under its own heading.
  expect(listed("일부 단어만 일치")).toEqual(["Tab 1 열기", "인그레스 전환 열기"]);
  expect(rows()[0]?.querySelector("[data-search-evidence]")?.textContent).toBe("메일 정리");
});

test("the arrow keys reach the results and pressing one opens it and ends the search", async () => {
  await describe();
  await type("메일");
  await key(field(), "ArrowDown");
  expect(document.activeElement).toBe(rows()[0]);
  await key(required(rows()[0]), "ArrowUp");
  expect(document.activeElement).toBe(field());

  await key(field(), "Enter");
  expect(field().value).toBe("");
  expect(rows()).toHaveLength(0);
  await until(
    () =>
      container.querySelector('.workspace-row[data-sortable-id="w2"] [aria-current="page"]') !==
      null,
  );
});

test("a word of an Agent conversation finds its Pane once the Host answers", async () => {
  await describe();
  const agentSearch = vi.mocked(api.agentSearch).mockImplementation(async (_daemon, query) => ({
    panes: query.includes("롤백")
      ? [{ paneId: "p2", excerpts: ["…배포가 실패하면 이전 버전으로 롤백하는 절차를 정리해줘"] }]
      : [],
  }));
  // Nothing open is named or described with the word; the conversation is.
  await type("롤백");
  expect(rows()).toHaveLength(0);
  await until(() => rows().length === 1);
  expect(agentSearch).toHaveBeenLastCalledWith("d1", "롤백");
  expect(names()).toEqual(["인그레스 전환 열기"]);
  const evidence = required(rows()[0]?.querySelector<HTMLElement>("[data-search-evidence]"));
  expect(evidence.dataset.searchEvidence).toBe("content");
  expect(evidence.querySelector("mark")?.textContent).toBe("롤백");

  // Words may be split between the conversation and the title.
  await type("롤백 인그레스");
  expect(names()).toEqual(["인그레스 전환 열기"]);
  // Nothing holds both words; each is found in one place.
  await type("롤백 메일");
  expect(listed("검색 결과")).toEqual([]);
  expect(listed("일부 단어만 일치")).toEqual(["Tab 3 열기", "인그레스 전환 열기"]);
});
