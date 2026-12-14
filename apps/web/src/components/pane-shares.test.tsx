// @vitest-environment jsdom
import { type Child, mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PaneShare } from "../api";
import { HostSharesSettings, PaneShareDialog } from "./pane-shares";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
/** Mounts `view` in the container in place of what was there. */
function render(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

function share(patch: Partial<PaneShare>): PaneShare {
  return {
    id: "share-1",
    paneId: "pane-1",
    mode: "read",
    hint: "a7Kq",
    createdAt: "2026-11-11T01:00:00.000Z",
    expiresAt: "2026-11-18T01:00:00.000Z",
    guests: [],
    ...patch,
  };
}

let unmount: (() => void) | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(async () => {
  unmount?.();
  unmount = undefined;
  await act(async () => document.body.replaceChildren());
});

function button(text: string) {
  const found = [...document.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

test("the dialog makes a week-long read link by default and shows it once", async () => {
  let shares: PaneShare[] = [];
  const load = vi.fn(async () => ({ shares }));
  const create = vi.fn(async (_pane: string, request: { mode: string; lifetime: string }) => {
    const made = share({ mode: request.mode as PaneShare["mode"] });
    shares = [made];
    return {
      share: made,
      presented: async () => {},
      url: "https://stoa.example.com/s/secret-a7Kq",
    };
  });
  await act(async () =>
    render(
      <PaneShareDialog
        paneId="pane-1"
        open
        onOpenChange={() => {}}
        canShare
        load={load}
        create={create}
      />,
    ),
  );
  expect(document.body.textContent).toContain("링크를 연 사람은 대화와 하위 대화를 읽기만 합니다.");
  await act(async () => button("링크 만들기").click());
  expect(create).toHaveBeenCalledWith("pane-1", { mode: "read", lifetime: "week" });
  expect(document.body.textContent).toContain("https://stoa.example.com/s/secret-a7Kq");
  expect(document.body.textContent).toContain("링크는 지금만 복사할 수 있습니다.");
  expect(document.body.textContent).toContain("공유 중인 링크");
  expect(document.body.textContent).toContain("…a7Kq");
});

test("a temporary device sees the links but makes none", async () => {
  await act(async () =>
    render(
      <PaneShareDialog
        paneId="pane-1"
        open
        onOpenChange={() => {}}
        canShare={false}
        load={async () => ({ shares: [share({ mode: "write" })] })}
      />,
    ),
  );
  expect(document.body.textContent).toContain("임시 접속에서는 공유 링크를 만들 수 없습니다.");
  expect(
    [...document.querySelectorAll("button")].some((b) => b.textContent?.includes("링크 만들기")),
  ).toBe(false);
  expect(document.body.textContent).toContain("입력 가능");
});

test("Host settings list every link with its conversation and revoke one after confirming", async () => {
  let shares = [
    share({
      mode: "write",
      guests: [
        {
          name: "김팀원",
          openedAt: "2026-11-11T02:00:00.000Z",
          lastSeenAt: "2026-11-11T03:00:00.000Z",
        },
      ],
    }),
    share({ id: "share-2", paneId: "pane-2", hint: "Zz90", forkedFrom: "share-1" }),
  ];
  const revoke = vi.fn(async (id: string) => {
    shares = shares.filter((candidate) => candidate.id !== id);
  });
  await act(async () =>
    render(
      <HostSharesSettings
        hostId="host-1"
        describePane={(paneId) => (paneId === "pane-1" ? "버그 조사" : null)}
        load={async () => ({ shares })}
        revoke={revoke}
      />,
    ),
  );
  expect(container.textContent).toContain("버그 조사");
  expect(container.textContent).toContain("김팀원");
  expect(container.textContent).toContain("게스트 fork");
  const revokeButton = container.querySelector<HTMLButtonElement>('[aria-label="…Zz90 공유 해제"]');
  await act(async () => revokeButton?.click());
  await act(async () => button("공유 해제").click());
  expect(revoke).toHaveBeenCalledWith("share-2");
  expect(container.textContent).not.toContain("Zz90");
});
