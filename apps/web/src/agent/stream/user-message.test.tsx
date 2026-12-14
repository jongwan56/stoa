// @vitest-environment jsdom
import { nativeImageKey, omittedImageKey } from "@stoa/agent-core/attachment-store";
import type { AgentServices } from "@stoa/agent-core/services";
import type { UserMessageItem } from "@stoa/agent-core/transcript";
import { createMessageFolds } from "@stoa/agent-core/user-row-disclosure";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import { type Accessor, signal } from "@stoa/view";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RewindRestore } from "../panels/rewind-restore";
import {
  agentReport,
  clientFixture,
  FIXTURE_TIME,
  fixtureServer,
  mountView,
  paneModel,
  settle,
} from "../test-kit";
import { DisclosureHolding } from "./disclosure";
import { MessageFoldsContext, UserMessage, type UserMessageProps } from "./user-message";

/** Heights the message bodies report, by the text they hold; jsdom lays nothing out. */
let heights = new Map<string, number>();
let mouse = true;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly changed: (entries: { target: Element }[]) => void) {}
      observe(element: HTMLElement) {
        Object.defineProperty(element, "offsetHeight", {
          configurable: true,
          get: () => heights.get(element.textContent ?? "") ?? 40,
        });
        // As a browser does, it reports the element's size once it is observed.
        queueMicrotask(() => this.changed([{ target: element }]));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query.includes("pointer: fine") ? mouse : false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  heights = new Map();
  mouse = true;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An agent that rewinds its conversation and its file changes, but not both at once. */
const REWINDS: AgentCapabilityFlags = {
  ...agentReport().capabilities,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
};

const sent = (fields: Partial<UserMessageItem> = {}): UserMessageItem => ({
  kind: "user_message",
  id: "row-1",
  messageId: "message-1",
  text: "테스트를 돌려 주세요.",
  timestamp: new Date(FIXTURE_TIME),
  ...fields,
});

/** A message row in a conversation, with the conversation's folds, hold and Composer. */
function showMessage(props: UserMessageProps, restored: string[] = []) {
  const folds = createMessageFolds();
  const holds: (string | undefined)[] = [];
  const restore = {
    capture: () => (words: string) => {
      restored.push(words);
    },
  };
  const mounted = mountView((current: Accessor<UserMessageProps>) => {
    const Row = () => UserMessage(current);
    return (
      <MessageFoldsContext.Provider value={() => folds}>
        <DisclosureHolding.Provider
          value={(apply, hint) => {
            holds.push(hint?.triggerEdge);
            apply();
          }}
        >
          <RewindRestore.Provider value={restore}>
            <Row />
          </RewindRestore.Provider>
        </DisclosureHolding.Provider>
      </MessageFoldsContext.Provider>
    );
  }, props);
  const button = (name: string) =>
    [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => element.getAttribute("aria-label") === name || element.textContent === name,
    );
  return { ...mounted, holds, restored, button };
}

async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

function press(element: Element | null | undefined) {
  element?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

const REWIND = "이 메시지 시점으로 되돌리기";
const menuItems = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent);

describe("a sent message", () => {
  test("shows its words with when it was sent, a rewind and a copy under them", () => {
    const { container, button } = showMessage({ row: sent(), capabilities: REWINDS });
    expect(container.querySelector("[data-message-text]")?.textContent).toBe(
      "테스트를 돌려 주세요.",
    );
    expect(container.querySelector("[data-testid=user-message-timestamp]")?.textContent).not.toBe(
      "",
    );
    expect(button(REWIND)).toBeTruthy();
    expect(button("메시지 복사")).toBeTruthy();
  });

  test("keeps its actions out of sight until a mouse points at it, and in sight on touch", () => {
    const actions = (root: ParentNode) =>
      root.querySelector<HTMLElement>("[data-testid=user-message-trailing-row]")?.style.opacity;
    const { container } = showMessage({ row: sent() });
    expect(actions(container)).toBe("0");
    container
      .querySelector(".cursor-auto")
      ?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(actions(container)).toBe("1");
    // One still on its way keeps them hidden.
    const busy = showMessage({ row: sent({ id: "row-3" }), pending: true });
    busy.container
      .querySelector(".cursor-auto")
      ?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(actions(busy.container)).toBe("0");
    expect(
      busy.container.querySelector("[data-testid=user-message]")?.getAttribute("aria-busy"),
    ).toBe("true");
  });

  test("keeps its actions in sight on a screen without a fine pointer", () => {
    mouse = false;
    const { container } = showMessage({ row: sent() });
    const row = container.querySelector<HTMLElement>("[data-testid=user-message-trailing-row]");
    expect(row?.style.opacity).toBe("1");
    expect(row?.style.pointerEvents).toBe("auto");
  });

  test("rewinds the agent itself, then gives its words back to the Composer", async () => {
    let rewound = () => {};
    const done = { requestId: "r", agentId: "fixture-pane", error: null, ok: true };
    const rewindAgent = vi.fn(
      () => new Promise<typeof done>((resolve) => (rewound = () => resolve(done))),
    );
    const history = vi.fn(async () => undefined);
    const model = paneModel({ client: clientFixture({ rewindAgent }) });
    model.setServices({ history } as unknown as AgentServices);
    const restored: string[] = [];
    const { button } = showMessage(
      {
        row: sent(),
        capabilities: REWINDS,
        model,
        client: model.client(),
        serverId: fixtureServer(),
        agentId: "fixture-pane",
      },
      restored,
    );
    press(button(REWIND));
    await frames();
    expect(document.body.textContent).toContain("되돌린 이후의 상태는 복구할 수 없습니다");
    expect(menuItems()).toEqual(["대화 되감기", "파일 되감기"]);
    press(document.querySelector("[data-testid=rewind-menu-conversation]"));
    await settle();
    expect(rewindAgent).toHaveBeenCalledExactlyOnceWith(
      "fixture-pane",
      "message-1",
      "conversation",
    );
    // While the agent rewinds, the menu stays open and nothing else can be chosen.
    expect(button(REWIND)?.disabled).toBe(true);
    expect(
      document.querySelector("[data-testid=rewind-menu-files]")?.hasAttribute("data-disabled"),
    ).toBe(true);
    rewound();
    await frames();
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ direction: "tail" }));
    expect(restored).toEqual(["테스트를 돌려 주세요."]);
    expect(menuItems()).toEqual([]);
    expect(button(REWIND)?.disabled).toBe(false);
  });

  test("rewinding only files leaves the Composer alone, and a failure says why", async () => {
    const rewindAgent = vi.fn(async () => ({
      requestId: "r",
      agentId: "a",
      error: null,
      ok: true,
    }));
    const model = paneModel({ client: clientFixture({ rewindAgent }) });
    const restored: string[] = [];
    const error = vi.fn();
    const shown = showMessage(
      {
        row: sent(),
        capabilities: REWINDS,
        model,
        client: model.client(),
        serverId: fixtureServer(),
        agentId: "fixture-pane",
        toast: { show: vi.fn(), copied: vi.fn(), error },
      },
      restored,
    );
    press(shown.button(REWIND));
    await frames();
    press(document.querySelector("[data-testid=rewind-menu-files]"));
    await frames();
    expect(rewindAgent).toHaveBeenCalledWith("fixture-pane", "message-1", "files");
    expect(restored).toEqual([]);

    shown.props.set({ ...shown.props.peek(), client: null });
    press(shown.button(REWIND));
    await frames();
    press(document.querySelector("[data-testid=rewind-menu-conversation]"));
    await frames();
    expect(error).toHaveBeenCalledOnce();
    expect(rewindAgent).toHaveBeenCalledTimes(1);
  });

  test("offers no rewind in a read-only conversation or where the agent has none", () => {
    expect(
      showMessage({ row: sent(), capabilities: REWINDS, readOnly: true }).button(REWIND),
    ).toBeUndefined();
    const none = showMessage({
      row: sent({ id: "row-2" }),
      capabilities: { ...REWINDS, supportsRewindConversation: false, supportsRewindFiles: false },
    });
    expect(none.button(REWIND)).toBeUndefined();
    expect(none.button("메시지 복사")).toBeTruthy();
  });

  test("folds behind 더 보기 when long, and opens and folds again held at its button", async () => {
    const long = "긴 메시지 ".repeat(80);
    heights.set(long, 900);
    const { container, button, holds } = showMessage({ row: sent({ text: long }) });
    await settle();
    const preview = container.querySelector<HTMLElement>(".bg-interactive-pressed > div");
    expect(preview?.style.maxHeight).toBe("240px");
    expect(preview?.style.maskImage).toContain("linear-gradient");
    press(button("더 보기"));
    expect(holds).toEqual(["bottom"]);
    expect(preview?.style.maxHeight).toBe("");
    expect(preview?.style.maskImage).toBe("");
    press(button("접기"));
    expect(preview?.style.maxHeight).toBe("240px");
    // A short one has nothing to fold.
    const short = showMessage({ row: sent({ id: "row-2" }) });
    await settle();
    expect(short.button("더 보기")).toBeUndefined();
  });
});

describe("a message another agent sent", () => {
  test("from a Claude subagent names it, copies, and is nothing of the user's to rewind to", () => {
    const { container, button } = showMessage({
      row: sent({
        text: "done-8",
        sender: { kind: "agent", name: "general-purpose", taskId: "a1", handback: true },
      }),
      capabilities: REWINDS,
    });
    expect(container.textContent).toContain("general-purpose이(가) 보냄");
    expect(button(REWIND)).toBeUndefined();
    expect(button("메시지 복사")).toBeTruthy();
  });

  test("from the main agent names it in the App's language", () => {
    const { container } = showMessage({
      row: sent({ sender: { kind: "agent", name: "main agent", role: "coordinator" } }),
    });
    expect(container.textContent).toContain("메인 에이전트이(가) 보냄");
  });

  test("from another Stoa agent opens that agent's Pane where Stoa can", () => {
    const openAgent = vi.fn(async () => undefined);
    const canOpen = signal(true);
    const model = paneModel();
    model.setServices({
      canOpenAgent: () => canOpen(),
      openAgent,
      notify: vi.fn(),
    } as unknown as AgentServices);
    const row = sent({ sender: { id: "reviewer", title: "리뷰 에이전트" } });
    const shown = showMessage({ row, model, serverId: fixtureServer() });
    press(shown.button("리뷰 에이전트이(가) 보냄"));
    expect(openAgent).toHaveBeenCalledWith("reviewer");
    canOpen.set(false);
    const label = showMessage({ row: { ...row, id: "row-2" }, model, serverId: fixtureServer() });
    expect(label.button("리뷰 에이전트이(가) 보냄")).toBeUndefined();
    expect(label.container.textContent).toContain("리뷰 에이전트이(가) 보냄");
  });
});

test("an image the agent did not read shows as such and does not open", () => {
  const image = (id: string, storageKey: string) => ({
    id,
    mimeType: "image/png",
    storageType: "web-indexeddb" as const,
    storageKey,
    createdAt: 0,
  });
  const { container } = showMessage({
    row: sent({
      text: "",
      images: [
        image("read", nativeImageKey("stoa:agent", "message-1", 0)),
        image("omitted", omittedImageKey("stoa:agent", "message-1", 1)),
      ],
    }),
  });
  expect(
    container.querySelector('[role="img"][aria-label="에이전트가 읽지 못한 이미지"]'),
  ).toBeTruthy();
  expect(container.querySelectorAll('[aria-label="첨부한 이미지 보기"]')).toHaveLength(1);
  // Without words there is nothing to copy and no row of actions.
  expect(container.querySelector("[data-testid=user-message-trailing-row]")).toBeNull();
});

test("a message that loses its sender draws as the user's own", () => {
  const { container, props } = showMessage({
    row: sent({ sender: { kind: "agent", name: "general-purpose", taskId: "a1", handback: true } }),
  });
  props.set({ row: sent() });
  expect(container.textContent).not.toContain("보냄");
});

test("a replayed message without a timestamp omits the timestamp label", () => {
  const { container } = showMessage({ row: sent({ timestamp: null }) });
  expect(container.querySelector("[data-testid=user-message-timestamp]")).toBeNull();
  expect(container.querySelector("[data-testid=user-message-trailing-row]")).toBeTruthy();
});
