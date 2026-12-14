/** @vitest-environment jsdom */
import {
  clearContextAttachments,
  collectContextAttachments,
  contextAttachments,
  draftAttachmentScopeKey,
  draftContextScope,
  resetContextAttachments,
  setContextAttachments,
  workspaceContextScope,
} from "@stoa/agent-core/context-attachments";
import { consumeCapturedContext } from "@stoa/agent-core/context-capture";
import { afterEach, expect, test } from "vitest";
import type { ContextAttachment } from "./types";

const host = { serverId: "studio", workspaceId: "site", cwd: "/srv/site" };
const workspace = workspaceContextScope(host);
const draft = draftContextScope("draft_7");

function note(id: string, text = "Look at the header"): ContextAttachment {
  return { kind: "github.pull_request_comment", id, title: "PR note", text };
}

function element(selector: string): ContextAttachment {
  return {
    kind: "browser_element",
    attachment: {
      url: "https://preview.example.org/",
      selector,
      tag: "nav",
      text: "Menu",
      outerHTML: `<nav class="${selector}">Menu</nav>`,
      computedStyles: {},
      boundingRect: { x: 0, y: 0, width: 300, height: 40 },
      reactSource: null,
      parentChain: [],
      children: [],
      formatted: selector,
    },
  };
}

afterEach(resetContextAttachments);

test("a workspace scope follows its id on one Host, else its directory", () => {
  expect(workspaceContextScope({ ...host, cwd: "/elsewhere" })).toBe(workspace);
  expect(workspaceContextScope({ ...host, serverId: " studio " })).toBe(workspace);
  expect(workspaceContextScope({ ...host, serverId: "laptop" })).not.toBe(workspace);
  expect(workspaceContextScope({ serverId: "studio", cwd: "/srv/site//" })).toBe(
    "workspace-attachments:server=studio:cwd=%2Fsrv%2Fsite",
  );
  expect(workspaceContextScope({ serverId: "studio", cwd: "/" })).toBe(
    "workspace-attachments:server=studio:cwd=%2F",
  );
  expect(draft).toBe("workspace-attachments:draft=draft_7");
  expect(draftAttachmentScopeKey(" ")).toBe("");
  expect(draftAttachmentScopeKey("draft_7")).toBe(draft);
});

test("a composer reads its scopes in order, and a cleared scope is gone", () => {
  const mine = note("mine");
  const shared = note("shared");
  setContextAttachments(draft, [mine]);
  setContextAttachments(workspace, [shared]);
  expect(collectContextAttachments([` ${draft} `, "", workspace])).toEqual([mine, shared]);
  clearContextAttachments(draft);
  expect(contextAttachments(draft)).toEqual([]);
  expect(collectContextAttachments([draft, workspace])).toEqual([shared]);
});

test("sending context removes it from every scope and leaves the rest", () => {
  const sentNote = note("sent");
  const sentElement = element("nav.top");
  const kept = note("kept");
  setContextAttachments(draft, [sentNote, sentElement]);
  setContextAttachments(workspace, [kept, { ...sentNote }]);
  consumeCapturedContext([sentElement, sentNote]);
  expect(contextAttachments(draft)).toEqual([]);
  expect(contextAttachments(workspace)).toEqual([kept]);
});
