/** @vitest-environment jsdom */
import type { OwnAttachment } from "@stoa/agent-core/attachments/types";
import { beforeEach, expect, test, vi } from "vitest";

const collected = vi.hoisted(() => ({ runs: [] as ReadonlySet<string>[] }));
vi.mock("@stoa/agent-core/pane-attachments", () => ({
  sweepAttachments: async (referenced: ReadonlySet<string>) => {
    collected.runs.push(referenced);
  },
}));

const storageKey = "stoa-drafts";
const draftKey = "agent:host:pane";

function picture(id: string): OwnAttachment {
  return {
    kind: "image",
    metadata: {
      id,
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: `attachments/${id}`,
      fileName: `${id}.png`,
      createdAt: 1,
    },
  };
}

/** The draft modules as a new page load finds them, reading what this browser holds now. */
async function load() {
  vi.resetModules();
  const drafts = await import("@stoa/agent-core/drafts");
  const binding = await import("@stoa/agent-core/composer-draft");
  return { ...drafts, ...binding };
}

const saved = () => JSON.parse(localStorage.getItem(storageKey) ?? "null");

beforeEach(() => {
  localStorage.clear();
  collected.runs = [];
});

test("reads the drafts an earlier release saved and saves them in the same form", async () => {
  const earlier = {
    version: 1,
    drafts: {
      [draftKey]: { text: '초안 ✍️ with\nnew lines and "quotes"', attachments: [picture("kept")] },
      "draft:host:draft_1": {
        text: "kept text",
        attachments: [{ kind: "github_issue" }, picture("readable")],
      },
      "agent:host:other": { text: 7, attachments: [] },
    },
  };
  localStorage.setItem(storageKey, JSON.stringify(earlier));
  const { draftInput, editDraftText, flushDrafts } = await load();
  expect(draftInput(draftKey)).toEqual(earlier.drafts[draftKey]);
  // An attachment that no longer reads is left out alone; its draft keeps the rest.
  expect(draftInput("draft:host:draft_1")).toEqual({
    text: "kept text",
    attachments: [picture("readable")],
  });
  // A draft that no longer reads is left out alone.
  expect(draftInput("agent:host:other")).toBeUndefined();

  editDraftText("agent:host:second", "second");
  flushDrafts();
  expect(saved()).toEqual({
    version: 1,
    drafts: {
      [draftKey]: earlier.drafts[draftKey],
      "draft:host:draft_1": { text: "kept text", attachments: [picture("readable")] },
      "agent:host:second": { text: "second", attachments: [] },
    },
  });
});

test("an unreadable record starts with no drafts", async () => {
  localStorage.setItem(storageKey, JSON.stringify({ version: 2, drafts: {} }));
  expect((await load()).draftInput(draftKey)).toBeUndefined();
  localStorage.setItem(storageKey, "not json");
  expect((await load()).draftInput(draftKey)).toBeUndefined();
});

test("typing is saved after a short wait, and at once when the page hides", async () => {
  vi.useFakeTimers();
  try {
    const { editDraftText } = await load();
    editDraftText(draftKey, "a");
    editDraftText(draftKey, "ab");
    expect(localStorage.getItem(storageKey)).toBeNull();
    vi.advanceTimersByTime(200);
    expect(saved().drafts[draftKey].text).toBe("ab");
    editDraftText(draftKey, "abc");
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(saved().drafts[draftKey].text).toBe("abc");
  } finally {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.useRealTimers();
  }
});

test("a sent or emptied draft is not saved but keeps its images from collection a while", async () => {
  const { draftInput, editDraftText, flushDrafts, settleDraft, updateDraftInput } = await load();
  updateDraftInput(draftKey, (input) => ({ ...input, attachments: [picture("shown")] }));
  editDraftText(draftKey, "message");
  await Promise.resolve();
  expect([...(collected.runs.at(-1) ?? [])]).toContain("shown");

  settleDraft(draftKey, "sent");
  flushDrafts();
  expect(draftInput(draftKey)).toBeUndefined();
  expect(saved().drafts).toEqual({});
  await Promise.resolve();
  expect([...(collected.runs.at(-1) ?? [])]).not.toContain("shown");

  // Removing the last text and attachment counts as abandoning the draft.
  editDraftText(draftKey, "again");
  editDraftText(draftKey, "");
  flushDrafts();
  expect(saved().drafts).toEqual({});
});

test("a reopened composer finds its text and attachments", async () => {
  const { paneDraft, flushDrafts } = await load();
  const first = paneDraft(draftKey);
  const detach = first.attach();
  first.editText("Remember this");
  first.setAttachments([picture("kept")]);
  // Letting go of the draft saves what was typed in the last frame.
  detach();
  flushDrafts();

  const { paneDraft: reloaded } = await load();
  const second = reloaded(draftKey);
  expect(second.text()).toBe("Remember this");
  expect(second.attachments()).toEqual([picture("kept")]);
});

test("typing reaches the draft after the frame it was typed in", async () => {
  vi.useFakeTimers();
  try {
    const { paneDraft } = await load();
    const draft = paneDraft(draftKey);
    draft.editText("Typed");
    expect(draft.text()).toBe("");
    vi.advanceTimersByTime(50);
    expect(draft.text()).toBe("Typed");
  } finally {
    vi.useRealTimers();
  }
});

test("text set from outside is saved at once and offered to the field each time", async () => {
  const { paneDraft } = await load();
  const draft = paneDraft(draftKey);
  expect(draft.replacement()).toBeNull();
  draft.editText("typing");
  draft.replaceText("From rewind");
  const first = draft.replacement();
  expect(first?.text).toBe("From rewind");
  expect(draft.text()).toBe("From rewind");
  // The same text set again is a new replacement.
  draft.replaceText("From rewind");
  expect(draft.replacement()).not.toBe(first);
});

test("each composer's key reads its own draft", async () => {
  const { paneDraft, editDraftText } = await load();
  editDraftText("agent:host:a", "first");
  editDraftText("agent:host:b", "second");
  expect(paneDraft("agent:host:a").text()).toBe("first");
  expect(paneDraft("agent:host:b").text()).toBe("second");
});

test.each(["sent", "abandoned"] as const)("clearing as %s empties the composer", async (how) => {
  const { paneDraft } = await load();
  const draft = paneDraft(draftKey);
  draft.setAttachments([picture("gone")]);
  draft.editText("pending");
  draft.clear(how);
  expect(draft.text()).toBe("");
  expect(draft.attachments()).toEqual([]);
});
