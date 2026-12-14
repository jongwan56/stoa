// @vitest-environment jsdom

import { paneDraft } from "@stoa/agent-core/composer-draft";
import { resetDrafts } from "@stoa/agent-core/drafts";
import { text } from "@stoa/agent-core/i18n/text";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { createShortcutRouter } from "@stoa/agent-core/shortcut-router";
import type { Accessor } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clientFixture, FIXTURE_PANE, mountView, paneModel, rows, settle } from "../test-kit";
import { Composer } from "./composer";
import { PaneComposer } from "./editing-session";

vi.mock("@stoa/agent-core/pane-attachments", async (original) => ({
  ...(await original<object>()),
  sweepAttachments: async () => {},
}));

const toast = { show: vi.fn(), error: vi.fn(), dismiss: vi.fn() } as never;
let tests = 0;
/** A draft key of the test's own, so nothing an earlier test typed lands in it. */
let draftKey = "";

/** Sizes never change in jsdom. */
class StillResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  draftKey = `agent:fixture:pane-${++tests}`;
  vi.stubGlobal("ResizeObserver", StillResizeObserver);
  resetDrafts();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

function composer(model: PaneModel, focused = true) {
  const draft = paneDraft(draftKey);
  const session = new PaneComposer();
  const view = mountView(
    (props: Accessor<{ focused: boolean }>) => (
      <Composer
        model={model}
        serverId={model.serverId}
        agentId={FIXTURE_PANE}
        workspaceId="workspace"
        cwd={() => "/repo"}
        draft={draft}
        session={session}
        paneFocused={() => props().focused}
        compact={() => false}
        scopeKeys={() => []}
        toast={toast}
        keys={createShortcutRouter()}
        autoFocus={() => false}
      />
    ),
    { focused },
  );
  const field = view.container.querySelector("textarea") as HTMLTextAreaElement;
  const type = (text: string) => {
    field.value = text;
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  const key = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    field.dispatchEvent(event);
    return event;
  };
  return { view, draft, session, field, type, key };
}

test("the field opens with the Pane's unsent text and saves what is typed after the frame", async () => {
  paneDraft(draftKey).replaceText("left from before");
  const { field, type, draft } = composer(paneModel());
  expect(field.value).toBe("left from before");
  // The field owns its text: nothing binds its value.
  expect(field.getAttribute("value")).toBeNull();
  type("rewritten");
  expect(draft.text()).toBe("left from before");
  await vi.waitFor(() => expect(draft.text()).toBe("rewritten"));
});

test("an input method's text is saved once its composition ends, and its Enter stays its own", async () => {
  const sendAgentMessage = vi.fn(async (_agent: string, _text: string) => ({}) as never);
  const { field, type, key, draft } = composer(
    paneModel({ client: clientFixture({ sendAgentMessage }) }),
  );
  field.dispatchEvent(new CompositionEvent("compositionstart"));
  type("ㅎ");
  type("한");
  const composing = key({ key: "Enter", code: "Enter", isComposing: true });
  // Two frames pass: what is typed reaches the draft after one.
  await settle(80);
  expect(draft.text()).toBe("");
  expect(composing.defaultPrevented).toBe(false);
  // Safari ends the composition with a key reported as 229.
  key({ key: "Enter", code: "Enter", keyCode: 229 });
  field.dispatchEvent(new CompositionEvent("compositionend"));
  await vi.waitFor(() => expect(draft.text()).toBe("한"));
  expect(sendAgentMessage).not.toHaveBeenCalled();
});

test("a hardware Enter sends, while an on-screen keyboard's Enter and Shift+Enter add a line", async () => {
  const sendAgentMessage = vi.fn(async (_agent: string, _text: string) => ({}) as never);
  const { type, key, field } = composer(paneModel({ client: clientFixture({ sendAgentMessage }) }));
  type("first line");
  // No fine pointer here: an Enter without a physical key is the on-screen keyboard's.
  expect(key({ key: "Enter", code: "" }).defaultPrevented).toBe(false);
  expect(key({ key: "Enter", code: "Enter", shiftKey: true }).defaultPrevented).toBe(false);
  expect(sendAgentMessage).not.toHaveBeenCalled();

  expect(key({ key: "Enter", code: "Enter" }).defaultPrevented).toBe(true);
  await settle();
  expect(sendAgentMessage).toHaveBeenCalledWith(FIXTURE_PANE, "first line", expect.anything());
  expect(field.value).toBe("");
});

test("a send without the Host keeps the prompt and says so until the Host is back", async () => {
  const sendAgentMessage = vi.fn(async (_agent: string, _text: string) => ({}) as never);
  const client = clientFixture({ sendAgentMessage });
  const model = paneModel({ client: null });
  const { view, type, key, field } = composer(model);
  type("back again");
  key({ key: "Enter", code: "Enter" });
  await settle();
  const alert = view.container.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe(text("composer.errors.hostDisconnectedOnSend"));
  expect(alert?.closest("[data-slot=alert]")).not.toBeNull();
  expect(field.value).toBe("back again");
  expect(sendAgentMessage).not.toHaveBeenCalled();
  model.setClient(client);
  await settle();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

test("a key pressed in the field stays out of the Pane's own handlers", () => {
  const { view, key } = composer(paneModel());
  const pane = vi.fn();
  view.container.addEventListener("keydown", pane);
  key({ key: "a", code: "KeyA" });
  expect(pane).not.toHaveBeenCalled();
});

test("Up in the empty field brings back the last prompt sent, and Down takes it away", () => {
  const model = paneModel({ rows: [rows.user("older prompt"), rows.user("last prompt")] });
  const { key, field } = composer(model);
  expect(key({ key: "ArrowUp", code: "ArrowUp" }).defaultPrevented).toBe(true);
  expect(field.value).toBe("last prompt");
  key({ key: "ArrowDown", code: "ArrowDown" });
  expect(field.value).toBe("");
});

test("a queued prompt shows above the field and goes back into it to be edited", async () => {
  const model = paneModel();
  model.queue.write((queues) =>
    new Map(queues).set(FIXTURE_PANE, [{ id: "q1", text: "after this turn", attachments: [] }]),
  );
  const { view, field } = composer(model);
  expect(view.container.textContent).toContain("after this turn");
  const edit = view.container.querySelector<HTMLButtonElement>(
    `button[aria-label="${text("composer.attachments.editQueuedMessage")}"]`,
  );
  expect(edit).not.toBeNull();
  edit?.click();
  expect(field.value).toBe("after this turn");
  expect(view.container.textContent).not.toContain("after this turnafter");
  expect(model.conversation(FIXTURE_PANE).queued()).toEqual([]);
});

test("a field drawn again gets back the caret its Pane's last field left", async () => {
  const model = paneModel();
  paneDraft(draftKey).replaceText("keep my place");
  const first = composer(model);
  first.field.setSelectionRange(2, 6);
  first.field.dispatchEvent(new Event("select"));
  first.view.unmount();
  const session = first.session;
  const draft = paneDraft(draftKey);
  const again = mountView(
    () => (
      <Composer
        model={model}
        serverId={model.serverId}
        agentId={FIXTURE_PANE}
        workspaceId="workspace"
        cwd={() => "/repo"}
        draft={draft}
        session={session}
        paneFocused={() => true}
        compact={() => false}
        scopeKeys={() => []}
        toast={toast}
        keys={createShortcutRouter()}
        autoFocus={() => false}
      />
    ),
    null,
  );
  await settle();
  const field = again.container.querySelector("textarea") as HTMLTextAreaElement;
  expect(field.value).toBe("keep my place");
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 6]);
});

test("a paired Composer picks up encrypted text and preserves both edits across a conflict", async () => {
  const { api, bindTabDevice } = await import("../../api");
  const keys = await import("../../e2e/draft-key");
  const { importRootKey } = await import("../../e2e/crypto");
  const { webcrypto } = await import("node:crypto");
  vi.stubGlobal("crypto", webcrypto);
  const root = await importRootKey(new Uint8Array(32));
  const getKeys = vi
    .spyOn(keys, "draftKeys")
    .mockResolvedValue({ root, commitment: "same", historical: new Map() });
  let row: Awaited<ReturnType<typeof api.personalDraft>> = { revision: 0 };
  let attempts = 0;
  let complete!: () => void;
  const firstSave = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const endpoint = vi
    .spyOn(api, "personalDraft")
    .mockImplementation(async (_device, _pane, body) => {
      const value = body as {
        action: string;
        revision: number;
        operation: string;
        sealed: string;
        sending: boolean;
      };
      if (value.action === "read") return row;
      if (++attempts === 1) throw new Error("draft save failed");
      if (!row.revision) await firstSave;
      if (value.revision !== row.revision) throw new Error("conflict");
      row = {
        commitment: "same",
        revision: row.revision + 1,
        operation: value.operation,
        sealed: value.sealed,
        claim: value.sending ? value.operation : undefined,
      };
      return row;
    });
  try {
    bindTabDevice("phone");
    const phone = composer(paneModel());
    phone.type("휴대폰에서");
    const status = () => phone.view.container.querySelector('[role="status"]');
    await vi.waitFor(
      () =>
        expect(endpoint).toHaveBeenCalledWith(
          "phone",
          FIXTURE_PANE,
          expect.objectContaining({ action: "save" }),
        ),
      { timeout: 3000 },
    );
    await vi.waitFor(() => expect(status()).not.toBeNull());
    const failure = status();
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(status()).toBe(failure);
    complete();
    await vi.waitFor(() => expect(row.revision).toBe(1), { timeout: 3000 });
    expect(status()).toBeNull();
    expect(JSON.stringify(endpoint.mock.calls)).not.toContain("휴대폰에서");
    bindTabDevice("desktop");
    draftKey = "agent:desktop:copy";
    const desktop = composer(paneModel());
    await vi.waitFor(() => expect(desktop.field.value).toBe("휴대폰에서"));
    desktop.type("데스크톱 변경");
    phone.type("휴대폰 변경");
    await vi.waitFor(() => expect(row.revision).toBe(2), { timeout: 3000 });
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() =>
      expect(
        [phone, desktop].some((x) =>
          x.view.container.textContent?.includes(x === phone ? "데스크톱 변경" : "휴대폰 변경"),
        ),
      ).toBe(true),
    );
    expect(
      [phone, desktop].filter((x) => x.view.container.querySelector('[role="status"]')),
    ).toHaveLength(1);
    expect(phone.field.value).toBe("휴대폰 변경");
    expect(desktop.field.value).toBe("데스크톱 변경");
  } finally {
    bindTabDevice(null);
    getKeys.mockRestore();
    endpoint.mockRestore();
  }
});

async function pairedPhone(rejectClaim = false) {
  const { api, bindTabDevice } = await import("../../api");
  const keys = await import("../../e2e/draft-key");
  const { importRootKey } = await import("../../e2e/crypto");
  const { webcrypto } = await import("node:crypto");
  vi.stubGlobal("crypto", webcrypto);
  const root = await importRootKey(new Uint8Array(32));
  const getKeys = vi
    .spyOn(keys, "draftKeys")
    .mockResolvedValue({ root, commitment: draftKey, historical: new Map() });
  let revision = 0;

  const endpoint = vi
    .spyOn(api, "personalDraft")
    .mockImplementation(async (_device, _pane, body) => {
      const value = body as { action: string; sending?: boolean; operation?: string };
      if (value.action === "reserve") return { revision, claim: value.operation };
      if (value.action === "save") {
        if (rejectClaim && value.sending) throw new Error("claim refused");
        revision++;
      }
      return { revision };
    });
  bindTabDevice("phone");
  return {
    endpoint,
    revision: () => revision,
    allow: () => {
      rejectClaim = false;
    },
    close() {
      bindTabDevice(null);
      getKeys.mockRestore();
      endpoint.mockRestore();
    },
  };
}

test("an attachment larger than the draft store reserves the revision and goes only to the Host", async () => {
  const phone = await pairedPhone();
  const bytes = await import("@stoa/agent-core/attachment-bytes");
  const blob = new Blob();
  const size = 600 * 1024 * 1024;
  Object.defineProperty(blob, "size", { value: size });
  const read = vi.spyOn(bytes, "readAttachment").mockResolvedValue(blob);
  try {
    const fileName = "session.m4a";
    const mimeType = "audio/mp4";
    const uploadFile = vi.fn(async () => ({
      requestId: "r",
      error: null,
      file: { type: "uploaded_file" as const, id: "kept", fileName, mimeType, size, path: "kept" },
    }));
    const sendAgentMessage = vi.fn(async () => ({}) as never);
    const editor = composer(paneModel({ client: clientFixture({ uploadFile, sendAgentMessage }) }));
    editor.draft.setAttachments([
      {
        kind: "local_file",
        metadata: {
          id: "local",
          fileName,
          mimeType,
          byteSize: size,
          storageType: "web-indexeddb",
          storageKey: "local",
          createdAt: 0,
        },
      },
    ]);
    await vi.waitFor(
      () => expect(editor.view.container.textContent).toContain("초안 동기화 용량을 넘어"),
      { timeout: 3000 },
    );
    editor.key({ key: "Enter", code: "Enter" });
    await vi.waitFor(() => expect(sendAgentMessage).toHaveBeenCalledOnce());
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({ blob, fileName }));
    const actions = phone.endpoint.mock.calls.map(
      ([, , body]) => (body as { action: string }).action,
    );
    expect(actions).toContain("reserve");
    expect(actions).not.toContain("put");
  } finally {
    read.mockRestore();
    phone.close();
  }
});

test("a failed queue claim keeps the editor usable until a retry hands off the draft", async () => {
  const phone = await pairedPhone(true);
  try {
    const model = paneModel({
      agent: { status: "running", activeTurn: { turnId: "t", startedAt: null } },
    });
    const editor = composer(model);
    editor.type("queue this");
    const enqueue = () => editor.key({ key: "Enter", code: "Enter", ctrlKey: true });
    enqueue();
    await vi.waitFor(() => expect(editor.view.container.textContent).toContain("claim refused"));
    expect(editor.field.value).toBe("queue this");
    expect(model.conversation(FIXTURE_PANE).queued()).toHaveLength(0);
    phone.allow();
    enqueue();
    await vi.waitFor(() =>
      expect(
        model
          .conversation(FIXTURE_PANE)
          .queued()
          .map((item) => item.text),
      ).toEqual(["queue this"]),
    );
    expect(editor.field.value).toBe("");
  } finally {
    phone.close();
  }
});

test.each(["그거 없", ""])(
  "the send button includes the Korean IME candidate after '%s' with draft sync on",
  async (prefix) => {
    const phone = await pairedPhone();
    try {
      const sendAgentMessage = vi.fn(async () => ({}) as never);
      const { field, type, key, view } = composer(
        paneModel({ client: clientFixture({ sendAgentMessage }) }),
      );
      await vi.waitFor(() => expect(phone.endpoint).toHaveBeenCalled());
      type(prefix);
      field.dispatchEvent(new CompositionEvent("compositionstart"));
      type(`${prefix}애`);
      key({ key: "Enter", code: "Enter", isComposing: true });
      expect(sendAgentMessage).not.toHaveBeenCalled();
      const send = view.container.querySelector<HTMLButtonElement>(
        `button[aria-label="${text("composer.input.sendMessage")}"]`,
      );
      expect(send?.disabled).toBe(false);
      send?.click();
      await vi.waitFor(() =>
        expect(sendAgentMessage).toHaveBeenCalledWith(
          FIXTURE_PANE,
          `${prefix}애`,
          expect.anything(),
        ),
      );
      field.dispatchEvent(new CompositionEvent("compositionend"));
      await vi.waitFor(() => expect(phone.revision()).toBe(2));
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      expect(field.value).toBe("");
    } finally {
      phone.close();
    }
  },
);

test("an existing local draft syncs on opening the Composer without a prompt", async () => {
  const phone = await pairedPhone();
  try {
    paneDraft(draftKey).replaceText("기존 초안");
    const { field } = composer(paneModel());
    await vi.waitFor(() => expect(phone.revision()).toBe(1));
    expect(field.value).toBe("기존 초안");
    expect(JSON.stringify(phone.endpoint.mock.calls)).not.toContain("기존 초안");
  } finally {
    phone.close();
  }
});
