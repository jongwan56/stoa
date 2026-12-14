// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, api } from "../api";
import { receiveShareHandoff, SHARE_HANDOFF_LIFETIME_MS, shareHandoff } from "../share-handoff";
import { type ShareRoute, shareRoute } from "../share-route";
import { ShareApp, type ShareSurface } from "./share-page";

/** Stands in for the Agent Pane drawn where the page asks. */
function surface(current: ShareSurface | null) {
  for (const stale of document.querySelectorAll('[data-testid="surface"]')) stale.remove();
  if (current?.kind !== "conversation") return;
  current.onTitle("버그 조사");
  const element = document.createElement("div");
  element.dataset.testid = "surface";
  element.dataset.pane = current.paneId;
  element.dataset.readOnly = String(current.readOnly);
  element.dataset.subagent = current.subagentId ?? "";
  current.element.append(element);
}

const SHARE = "01900000-0000-7000-8000-000000000001";
const key = { secret: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", keyShareId: SHARE };
const view = {
  id: SHARE,
  keyShareId: SHARE,
  paneId: "pane-1",
  mode: "read" as const,
  expiresAt: "2026-11-18T01:00:00.000Z",
  hostOnline: true,
};

let unmount: (() => void) | undefined;
let container: HTMLDivElement;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
  await tick();
};
function render(initialRoute: ShareRoute) {
  unmount?.();
  if (initialRoute.kind === "link")
    window.history.replaceState(null, "", `/s/${initialRoute.token}#${key.secret}`);
  unmount = mount(<ShareApp initialRoute={initialRoute} surface={surface} />, container);
}
beforeEach(() => {
  sessionStorage.setItem(`stoa.share.secret/${SHARE}`, key.secret);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  window.dispatchEvent(new Event("pagehide"));
});

function at(path: string) {
  return shareRoute(new URL(path, window.location.origin));
}

test("share URLs are opaque", () => {
  expect(at("/s/abcDEF_-123")).toEqual({ kind: "link", token: "abcDEF_-123" });
  expect(at(`/shares/${SHARE}`)).toEqual({ kind: "conversation", shareId: SHARE });

  const handoffId = "abcdefghijklmnopqrstuv";
  expect(at(`/shares/${SHARE}/open/${handoffId}?cwd=/not-read`)).toEqual({
    kind: "handoff",
    shareId: SHARE,
    handoffId,
  });
  for (const other of [
    "/",
    "/s/",
    "/shares/not-an-id",
    `/shares/${SHARE}/files`,
    `/shares/${SHARE}/open/short`,
    "/pair/ABC",
  ])
    expect(at(other)).toBeNull();
});

test("a write link asks the guest's name, then shows the conversation at the guest's address", async () => {
  const open = vi
    .spyOn(api, "openShare")
    .mockResolvedValueOnce({ status: "nameRequired" })
    .mockResolvedValueOnce({ status: "opened", shareId: SHARE });
  vi.spyOn(api, "shareView").mockResolvedValue({ ...view, mode: "write", guestName: "김팀원" });
  window.history.replaceState(null, "", "/s/token");
  await act(async () => render({ kind: "link", token: "token" }));
  expect(container.textContent).toContain("이름");
  const input = container.querySelector<HTMLInputElement>("#share-guest-name");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, " 김팀원 ");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")?.requestSubmit());
  expect(open).toHaveBeenLastCalledWith("token", "김팀원");
  expect(window.location.pathname).toBe(`/shares/${SHARE}`);
  const surface = container.querySelector<HTMLElement>('[data-testid="surface"]');
  expect(surface?.dataset.pane).toBe("pane-1");
  expect(surface?.dataset.readOnly).toBe("false");
  expect(container.textContent).toContain("입력 가능");
});

test("a read link opens read-only, and an ended link says so", async () => {
  vi.spyOn(api, "openShare").mockResolvedValue({ status: "opened", shareId: SHARE });
  vi.spyOn(api, "shareView").mockResolvedValue({ ...view, hostOnline: false });
  await act(async () => render({ kind: "link", token: "token" }));
  const surface = container.querySelector<HTMLElement>('[data-testid="surface"]');
  expect(surface?.dataset.readOnly).toBe("true");
  expect(container.textContent).toContain("버그 조사");
  expect(container.textContent).toContain("읽기 전용");
  expect(container.textContent).toContain("Host 오프라인");

  vi.spyOn(api, "openShare").mockRejectedValue(new ApiError("없음", 404));
  await act(async () => render({ kind: "link", token: "old" }));
  expect(container.textContent).toContain("열 수 없는 링크");
});

class Channel {
  static readonly open = new Set<Channel>();
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor(readonly name: string) {
    Channel.open.add(this);
  }
  postMessage(data: unknown) {
    for (const peer of [...Channel.open]) {
      if (peer !== this && peer.name === this.name)
        peer.onmessage?.(new MessageEvent("message", { data }));
    }
  }
  close() {
    Channel.open.delete(this);
  }
}

test("a subagent handoff shows that child and can reload without the originating tab", async () => {
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.spyOn(api, "shareView").mockResolvedValue(view);
  const path = shareHandoff(SHARE, { kind: "subagent", subagentId: "child" }, key);
  const route = at(path);
  if (route?.kind !== "handoff") throw new Error("expected a handoff address");
  expect(path).not.toContain("child");
  await act(() => render(route));
  expect(container.querySelector<HTMLElement>('[data-testid="surface"]')?.dataset.subagent).toBe(
    "child",
  );
  expect(container.textContent).toContain("하위 대화");
  window.dispatchEvent(new Event("pagehide"));
  expect(Channel.open.size).toBe(0);
  await act(() => render(route));
  expect(container.querySelector<HTMLElement>('[data-testid="surface"]')?.dataset.subagent).toBe(
    "child",
  );
});

test("an expired handoff and a closed origin tab cannot disclose a target", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("BroadcastChannel", Channel);
  try {
    const target = {
      kind: "work",
      cwd: "/repo",
      target: { kind: "file", path: "/repo/a" },
    } as const;
    const expired = at(shareHandoff(SHARE, target, key));
    if (expired?.kind !== "handoff") throw new Error("expected a handoff address");
    await vi.advanceTimersByTimeAsync(SHARE_HANDOFF_LIFETIME_MS);
    const result = receiveShareHandoff(SHARE, expired.handoffId, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(SHARE_HANDOFF_LIFETIME_MS);
    expect(await result).toBeNull();

    const closed = at(shareHandoff(SHARE, target, key));
    if (closed?.kind !== "handoff") throw new Error("expected a handoff address");
    window.dispatchEvent(new Event("pagehide"));
    render(closed);
    await vi.advanceTimersByTimeAsync(SHARE_HANDOFF_LIFETIME_MS);
    expect(container.textContent).toContain("공유된 대화에서 다시 여세요");
    expect(container.querySelector("a")?.getAttribute("href")).toBe(`/shares/${SHARE}`);

    sessionStorage.clear();
    render(closed);
    await vi.advanceTimersByTimeAsync(SHARE_HANDOFF_LIFETIME_MS);
    expect(container.textContent).toContain("처음 받은 공유 링크");
    expect(container.querySelector("a")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
