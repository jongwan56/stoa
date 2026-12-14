import { expect, test } from "vitest";
import type { TrayAttachment } from "./types";
import * as context from "./workspace-attachment-utils";

const picked: TrayAttachment = {
  kind: "browser_element",
  attachment: {
    url: "http://localhost:5173/checkout",
    selector: "main > button.pay",
    tag: "button",
    text: "결제",
    outerHTML: '<button class="pay">결제</button>',
    computedStyles: { color: "rgb(0, 0, 0)" },
    boundingRect: { x: 4, y: 8, width: 120, height: 32 },
    reactSource: null,
    parentChain: ["main"],
    children: [],
    formatted: "<button> 결제 at main > button.pay",
  },
};
const check: TrayAttachment = {
  kind: "forge.change_request_check",
  id: "check-7",
  title: "lint",
  text: "error: unused import",
};
const screenshot: TrayAttachment = {
  kind: "image",
  metadata: {
    id: "shot",
    storageType: "web-indexeddb",
    storageKey: "shot",
    mimeType: "image/png",
    createdAt: 1,
  },
};
const fileRef: TrayAttachment = {
  kind: "workspace_file",
  path: "src/pay.ts",
  selection: { kind: "whole_file" },
};

test("a picked element and a change request's check are context; a person's own files are not", () => {
  expect([picked, check, screenshot, fileRef].map(context.isContextAttachment)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(context.isChangeRequestContext(check)).toBe(true);
  expect(context.isChangeRequestContext(picked)).toBe(false);
  expect(context.isContextAttachment(undefined)).toBe(false);
});

test("the draft keeps a person's own attachments, in their order", () => {
  expect(context.ownAttachments([screenshot, picked, fileRef, check])).toEqual([
    screenshot,
    fileRef,
  ]);
});

test("context goes to the agent as titled text; a person's own attachment is not sent from here", () => {
  expect(context.contextForAgent(picked)).toEqual({
    type: "text",
    mimeType: "text/plain",
    title: "Browser element · button",
    text: "<button> 결제 at main > button.pay",
  });
  expect(context.contextForAgent(check)).toEqual({
    type: "text",
    mimeType: "text/plain",
    title: "lint",
    text: "error: unused import",
  });
  expect(context.contextForAgent(screenshot)).toBeNull();
});
