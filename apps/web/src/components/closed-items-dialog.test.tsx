// @vitest-environment jsdom
import { mount, type Signal, signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { api, type ClosedItemSummary } from "../api";
import { ClosedItemsDialog, closedItemPlace } from "./closed-items-dialog";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};

let unmount: (() => void) | undefined;
let open: Signal<boolean> | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  open = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});
const item = (fields: Partial<ClosedItemSummary> = {}): ClosedItemSummary => ({
  daemonId: "d1",
  id: "closed",
  name: "Work",
  kind: "workspace",
  workspaceName: "Project",
  hostName: "Host",
  tabCount: 1,
  paneCount: 2,
  parts: [],
  paths: [],
  closedAt: "2000-01-01T00:00:00Z",
  ...fields,
});
const items = (count: number): ClosedItemSummary[] =>
  Array.from({ length: count }, (_, index) =>
    item({ id: `closed-${index}`, name: `Work ${index}` }),
  );
/** Shows the dialog open or closed; the first call mounts it. */
async function render(opened: boolean, onRestore = vi.fn(async () => {}), onOpenChange = vi.fn()) {
  if (open) open.set(opened);
  else {
    const container = document.createElement("div");
    document.body.append(container);
    const state = signal(opened);
    open = state;
    unmount = mount(
      <ClosedItemsDialog open={state} onOpenChange={onOpenChange} onRestore={onRestore} />,
      container,
    );
  }
  await tick();
  return { onRestore, onOpenChange };
}
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.getAttribute("aria-label") === label || button.textContent === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

test("loads only on open and searches all 2000 records while rendering 50 at a time", async () => {
  const list = vi.spyOn(api, "closedItems").mockResolvedValue(items(2000));
  await render(false);
  expect(list).not.toHaveBeenCalled();
  await render(true);
  expect(list).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll("li")).toHaveLength(50);
  await act(async () => button("더 보기").click());
  expect(document.querySelectorAll("li")).toHaveLength(100);
  const input = document.querySelector("input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "1999");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelectorAll("li")).toHaveLength(1);
  expect(document.body.textContent).toContain("Work 1999");
  expect(document.querySelector("time")?.dateTime).toBe("2000-01-01T00:00:00Z");
});

test("failed restore keeps its record and successful restore closes the dialog", async () => {
  vi.spyOn(api, "closedItems").mockResolvedValue(items(1));
  const restore = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Host가 삭제되었습니다."));
  const { onOpenChange } = await render(true, restore);
  await act(async () => button("Work 0 복구").click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Host가 삭제되었습니다.");
  expect(document.querySelectorAll("li")).toHaveLength(1);
  expect(button("Work 0 복구").disabled).toBe(false);
  expect(onOpenChange).not.toHaveBeenCalled();
  await act(async () => button("Work 0 복구").click());
  expect(restore).toHaveBeenLastCalledWith("closed-0");
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("list failure can be retried and empty state is clear", async () => {
  vi.spyOn(api, "closedItems")
    .mockRejectedValueOnce(new Error("연결 실패"))
    .mockResolvedValueOnce([]);
  await render(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("연결 실패");
  expect(document.body.textContent).not.toContain("최근 닫은 항목이 없습니다.");
  await act(async () => button("다시 시도").click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.body.textContent).toContain("최근 닫은 항목이 없습니다.");
});

test("a row says where its item was and counts only what is more than one Pane", () => {
  const tab = item({ kind: "tab", name: "Deploy", paneCount: 1 });
  expect(closedItemPlace(tab, false)).toBe("Project");
  expect(closedItemPlace({ ...tab, paneCount: 3 }, false)).toBe("Project · 패널 3개");
  expect(closedItemPlace(item({ kind: "pane", tabName: "Deploy", paneCount: 1 }), false)).toBe(
    "Project › Deploy",
  );
  expect(closedItemPlace(item({ tabCount: 3, paneCount: 5 }), false)).toBe(
    "워크스페이스 · 탭 3개 · 패널 5개",
  );
  expect(closedItemPlace(tab, true)).toBe("Project · Host");
});

test("rows sit under the day they were closed on and name a Host only among several", async () => {
  const now = new Date();
  const at = (daysAgo: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 9, 30).toISOString();
  const list = vi
    .spyOn(api, "closedItems")
    .mockResolvedValue([
      item({ id: "a", name: "A", kind: "tab", paneCount: 1, closedAt: at(0) }),
      item({ id: "b", name: "B", kind: "tab", paneCount: 1, closedAt: at(0) }),
      item({ id: "c", name: "C", kind: "tab", paneCount: 1, closedAt: at(1) }),
      item({ id: "d", name: "D", kind: "tab", paneCount: 1, closedAt: "2000-01-01T12:00:00Z" }),
    ]);
  await render(true);
  const days = [...document.querySelectorAll("section")].map((section) => [
    section.querySelector("h3")?.textContent,
    section.querySelectorAll("li").length,
  ]);
  expect(days).toEqual([
    ["오늘", 2],
    ["어제", 1],
    ["2000년 1월 1일", 1],
  ]);
  expect(button("A 복구").textContent).not.toContain("Host");

  list.mockResolvedValue([
    item({ id: "a", name: "A", kind: "tab", paneCount: 1 }),
    item({ id: "b", name: "B", kind: "tab", paneCount: 1, hostName: "Other" }),
  ]);
  await render(false);
  await render(true);
  expect(button("A 복구").textContent).toContain("Project · Host");
  expect(button("B 복구").textContent).toContain("Project · Other");
});

/** Types into the list's search field. */
async function search(text: string) {
  const input = document.querySelector("input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const listed = () =>
  [...document.querySelectorAll("li button")].map((row) => row.getAttribute("aria-label"));

test("a search reads descriptions, held Tabs and Panes, agents and paths, best first", async () => {
  const at = "2000-01-01T12:00:00Z";
  vi.spyOn(api, "closedItems").mockResolvedValue([
    item({
      id: "space",
      name: "인프라",
      description: "공용 클러스터를 손본다",
      tabCount: 2,
      parts: [
        { name: "인그레스 전환", description: "ingress-nginx를 Gateway로 옮긴다" },
        { name: "Terminal", description: null },
      ],
      paths: ["/repo/infra"],
      closedAt: at,
    }),
    item({
      id: "tab",
      kind: "tab",
      name: "메일 정리",
      paneCount: 1,
      pane: { kind: "agent", provider: "claude" },
      description: "안 읽은 메일을 읽음 처리한다",
      closedAt: at,
    }),
    item({
      id: "pane",
      kind: "pane",
      name: "gateway 메모",
      tabName: "문서",
      paneCount: 1,
      pane: { kind: "file", provider: null },
      paths: ["/repo/docs/gateway.md"],
      closedAt: at,
    }),
  ]);
  await render(true);
  // Without a query the rows stand under their day; a search ranks them as one list.
  expect(document.querySelectorAll("h3")).toHaveLength(1);
  await search("gateway");
  expect(document.querySelectorAll("h3")).toHaveLength(0);
  expect(listed()).toEqual(["gateway 메모 복구", "인프라 복구"]);
  const evidence = document.querySelector("[data-search-evidence]");
  expect(evidence?.textContent).toBe("ingress-nginx를 Gateway로 옮긴다");
  expect(evidence?.querySelector("mark")?.textContent).toBe("Gateway");
  // A row outside a day heading says its day.
  expect(document.querySelector("time")?.textContent).toBe("2000. 1. 1.");

  await search("인글 전환");
  expect(listed()).toEqual(["인프라 복구"]);
  await search("claude 읽음");
  expect(listed()).toEqual(["메일 정리 복구"]);
  // An item holding one of two words follows under its own heading.
  await search("repo infra");
  expect(listed()).toEqual(["인프라 복구", "gateway 메모 복구"]);
  expect(
    [...document.querySelectorAll("section")].map((section) => [
      section.querySelector("h3")?.textContent ?? "",
      section.querySelectorAll("li").length,
    ]),
  ).toEqual([
    ["", 1],
    ["일부 단어만 일치", 1],
  ]);
  await search("ㅁㅇ ㅈㄹ");
  expect(listed()).toEqual(["메일 정리 복구"]);
});

test("a word of a closed session's conversation finds its item once the Host answers", async () => {
  vi.spyOn(api, "closedItems").mockResolvedValue([
    item({
      id: "pad",
      kind: "pane",
      name: "스위치·PC 겸용 가성비 무선 게임패드 추천",
      tabName: "게임패드",
      paneCount: 1,
      pane: { kind: "agent", provider: "codex" },
    }),
    item({ id: "mail", kind: "tab", name: "메일 정리", paneCount: 1 }),
  ]);
  const asked = vi.spyOn(api, "closedItemSearch").mockImplementation(async (query) => ({
    items: query.includes("컨트롤러")
      ? [{ id: "pad", excerpts: ["…XBox 컨트롤러 기준으로 버튼 위치가 바뀌어 보이나?"] }]
      : [],
  }));
  await render(true);
  // The name says 게임패드; only the conversation says 컨트롤러.
  await search("컨트롤러");
  expect(listed()).toEqual([]);
  await vi.waitFor(() =>
    expect(listed()).toEqual(["스위치·PC 겸용 가성비 무선 게임패드 추천 복구"]),
  );
  expect(asked).toHaveBeenLastCalledWith("컨트롤러");
  const evidence = document.querySelector<HTMLElement>("[data-search-evidence]");
  expect(evidence?.dataset.searchEvidence).toBe("content");
  expect(evidence?.querySelector("mark")?.textContent).toBe("컨트롤러");
  // Every word is found now: two in the name, one in the conversation.
  await search("무선 게임 컨트롤러");
  expect(listed()).toEqual(["스위치·PC 겸용 가성비 무선 게임패드 추천 복구"]);
  expect(document.querySelector("h3")).toBeNull();
});
