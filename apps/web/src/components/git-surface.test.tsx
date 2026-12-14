// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type GitResult, PROTOCOL_MAJOR } from "../generated/protocol";
import type { GitQuery } from "../generated/v3-http-api.schema";
import { GitSurface, queryGit } from "./git-surface";

vi.mock("../host-operations", async (original) => ({
  ...(await original<typeof import("../host-operations")>()),
  gitLocation: () => ({ daemonId: "fixture", path: "/repo" }),
  requireHost: async () => {},
}));
vi.mock("../e2e/enrollment", () => ({
  invalidateRelayHostKey: vi.fn(),
  loadRelayHostKey: async () => ({ generation: 1, root: {} }),
}));
vi.mock("../e2e/values", () => ({
  openValue: vi.fn(),
  sealValue: async () => "e1.1.rpc.gitQuery.opaque",
}));

const oid = "a".repeat(40);
const data: Extract<GitResult, { type: "workbench" }> = {
  type: "workbench",
  head: oid,
  branch: "main",
  commits: [
    { oid, parents: [], subject: "Initial", refs: "main", author: "QA", date: "2026-09-07" },
  ],
  refs: [{ name: "main", oid, kind: "local", current: true }],
  remotes: ["origin"],
  upstream: "origin/main",
  ahead: 1,
  behind: 0,
  staged: [{ path: "same.txt", status: "M" }],
  unstaged: [{ path: "same.txt", status: "M" }],
  hasMore: false,
};
let clean = () => {};
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  clean();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
async function render(load: typeof queryGit) {
  const div = document.createElement("div");
  document.body.append(div);
  clean = mount(<GitSurface paneId="pane" path="/repo" load={load} />, div);
  await tick();
  return div;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
test("a plain-text error response reports the Git failure instead of a parse error", async () => {
  const fetchGit = vi.fn(
    async (_path: string, _init: RequestInit) => new Response("Bad Gateway", { status: 502 }),
  );
  vi.stubGlobal("fetch", fetchGit);
  await expect(queryGit("pane", { type: "workbench", limit: 1 })).rejects.toThrow(
    "서버가 응답하지 않습니다.",
  );
  expect(new Headers(fetchGit.mock.calls[0]?.[1].headers).get("X-Stoa-Protocol")).toBe(
    String(PROTOCOL_MAJOR),
  );
});
test("only transfers ask the Server to wait for a network operation", async () => {
  const send = vi.fn(
    async (_path: string, _init: RequestInit) => new Response(null, { status: 502 }),
  );
  vi.stubGlobal("fetch", send);
  const read: GitQuery = { type: "workbench", limit: 1 };
  const transfers: GitQuery[] = (["fetch", "pull", "push"] as const).map((action) => ({
    type: "network",
    action,
    operationId: crypto.randomUUID(),
    expectedHead: oid,
    expectedBranch: "main",
  }));
  for (const query of [read, ...transfers]) {
    await expect(queryGit("pane", query)).rejects.toThrow();
  }
  expect(
    send.mock.calls.map(([, init]) => new Headers(init.headers).get("X-Stoa-Git-Transfer")),
  ).toEqual([null, "1", "1", "1"]);
});
test("staged and unstaged selections request independent patches for the same file", async () => {
  const load = vi.fn<typeof queryGit>(async (_pane, query) => {
    if (query.type === "workbench") return data;
    if (query.type === "files") return { type: "files", files: [] };
    if (query.type === "fileDiff")
      return { type: "diff", text: `@@ -1 +1 @@\n-old\n+${query.revision.type}` };
    throw new Error("unexpected");
  });
  const div = await render(load);
  await act(async () => {
    Array.from(div.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("로컬 변경"))
      ?.click();
  });
  await tick();
  expect(div.querySelector(".git-diff")?.textContent).toContain("unstaged");
  await act(async () => {
    div.querySelector<HTMLButtonElement>('[aria-label="스테이징됨"] .git-file')?.click();
  });
  await tick();
  expect(div.querySelector(".git-diff")?.textContent).toContain("staged");
  expect(
    load.mock.calls.some(
      ([, q]) => q.type === "fileDiff" && q.revision.type === "staged" && q.path === "same.txt",
    ),
  ).toBe(true);
});
test("network failure stays visible after refresh and rapid clicks issue one operation", async () => {
  let reject: (reason: Error) => void = () => {};
  const load = vi.fn<typeof queryGit>(async (_pane, q) => {
    if (q.type === "workbench") return data;
    if (q.type === "files") return { type: "files", files: [] };
    if (q.type === "network")
      return new Promise((_resolve, fail) => {
        reject = fail;
      });
    throw new Error("unexpected");
  });
  const div = await render(load);
  const push = Array.from(div.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("푸시"),
  );
  await act(async () => {
    push?.click();
    push?.click();
  });
  expect(load.mock.calls.filter(([, q]) => q.type === "network")).toHaveLength(1);
  await act(async () => {
    reject(new Error("rejected upstream"));
  });
  await tick();
  expect(div.querySelector('[role="alert"]')?.textContent).toContain(
    "푸시하지 못했습니다: rejected upstream",
  );
  const request = load.mock.calls.find(([, q]) => q.type === "network")?.[1];
  expect(request).toMatchObject({
    type: "network",
    action: "push",
    expectedHead: oid,
    expectedBranch: "main",
  });
});

test.each([
  { snapshot: { upstream: undefined }, blocked: ["풀", "푸시"], enabled: ["가져오기"] },
  { snapshot: { branch: "Detached HEAD" }, blocked: ["풀", "푸시"], enabled: ["가져오기"] },
  { snapshot: { head: "" }, blocked: ["풀", "푸시"], enabled: ["가져오기"] },
  { snapshot: {}, blocked: ["풀"], enabled: ["가져오기", "푸시"] },
  {
    snapshot: { remotes: [], upstream: undefined },
    blocked: ["가져오기", "풀", "푸시"],
    enabled: [],
  },
])(
  "Git actions follow repository preconditions ($snapshot)",
  async ({ snapshot, blocked, enabled }) => {
    const load = vi.fn<typeof queryGit>(async (_pane, query) => {
      if (query.type === "workbench") return { ...data, ...snapshot };
      if (query.type === "files") return { type: "files", files: [] };
      throw new Error("unexpected query");
    });
    const div = await render(load);
    const action = (label: string) =>
      [...div.querySelectorAll(".git-network-actions button")].find(
        (button): button is HTMLButtonElement =>
          button instanceof HTMLButtonElement &&
          button.textContent?.trim().startsWith(label) === true,
      );
    for (const label of blocked) {
      const button = action(label);
      expect(button?.disabled).toBe(true);
      // A synthetic event can bypass the native disabled control, but it must never send a request.
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
    for (const label of enabled) expect(action(label)?.disabled).toBe(false);
    expect(load.mock.calls.filter(([, query]) => query.type === "network")).toHaveLength(0);
  },
);

test("scrolling near the end requests one page and retries a failed page without skipping it", async () => {
  let resolve: (value: GitResult) => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const load = vi.fn<typeof queryGit>(async (_pane, query) => {
    if (query.type === "files") return { type: "files", files: [] };
    if (query.type !== "workbench") throw new Error("unexpected");
    if (query.limit === 200) return { ...data, hasMore: true };
    return new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
  });
  const div = await render(load);
  const viewport = div.querySelector<HTMLElement>(".git-history");
  if (!viewport) throw new Error("Missing history");
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 2000 },
  });
  const scroll = async (top: number) =>
    act(async () => {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event("scroll"));
      viewport.dispatchEvent(new Event("scroll"));
    });
  const limits = () =>
    load.mock.calls.flatMap(([, query]) => (query.type === "workbench" ? [query.limit] : []));
  await scroll(100);
  expect(limits()).toEqual([200]);
  await scroll(1500);
  expect(limits()).toEqual([200, 400]);
  expect(div.textContent).toContain("이전 커밋을 불러오는 중");
  await scroll(1501);
  expect(limits()).toEqual([200, 400]);
  await act(async () => reject(new Error("offline")));
  await scroll(1502);
  expect(limits()).toEqual([200, 400]);
  await act(async () =>
    Array.from(div.querySelectorAll("button"))
      .find((b) => b.textContent === "다시 시도")
      ?.click(),
  );
  expect(limits()).toEqual([200, 400, 400]);
  await act(async () => resolve({ ...data, hasMore: false }));
  await scroll(1600);
  expect(limits()).toEqual([200, 400, 400]);
  expect(viewport.scrollTop).toBe(1600);
  expect(div.textContent).not.toContain("이전 커밋을 불러오는 중");
});
