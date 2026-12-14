// @vitest-environment jsdom
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { signal } from "@stoa/view";
import { screen } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { ImageViewer, type ImageViewerSource } from "./image-viewer";
import { AttachmentPill, AttachmentThumbnail } from "./pill";
import { getAgentAttachmentPillContent, getWorkspaceAttachmentPillContent } from "./pill-content";
import { SentAttachmentPill, SentImagePill } from "./sent-attachments";

const styleBars = vi.hoisted(() => vi.fn(async (_options: { style: string }) => {}));
vi.mock("@capacitor/core", async (importOriginal) => {
  const api = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...api,
    SystemBars: { setStyle: styleBars },
    Capacitor: { ...api.Capacitor, isNativePlatform: () => true, getPlatform: () => "android" },
  };
});

const store = vi.hoisted(() => ({ missing: new Set<string>(), released: [] as string[] }));

vi.mock("@stoa/agent-core/pane-attachments", () => ({
  lendPreviewUrl: async (file: KeptAttachment) => {
    if (store.missing.has(file.id)) throw new Error("not kept");
    return `blob:${file.id}`;
  },
  returnPreviewUrl: async ({ url }: { url: string }) => {
    store.released.push(url);
  },
}));

// jsdom draws no images, so every image measures this size.
vi.mock("../display/image-probe", () => ({
  naturalImageSize: async () => ({ width: 200, height: 100 }),
}));

/** Whether the screen has a fine pointer that hovers, as a desktop with a mouse does. */
let mouse = true;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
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
  mouse = true;
  store.missing.clear();
  store.released.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const kept = (id: string): KeptAttachment => ({
  id,
  storageType: "web-indexeddb",
  storageKey: id,
  mimeType: "image/png",
  createdAt: 0,
});

function hover(element: Element, over: boolean) {
  element.dispatchEvent(
    new PointerEvent(over ? "pointerenter" : "pointerleave", { pointerType: "mouse" }),
  );
}

function press(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

const button = (name: string) => screen.getByRole("button", { name });
const dialog = () => document.querySelector('[role="dialog"]');

test("a pill opens what it holds, and its corner button removes it once the pill is pointed at", () => {
  const pressed: string[] = [];
  mountView(
    () => (
      <AttachmentPill
        onOpen={() => pressed.push("open")}
        onRemove={() => pressed.push("remove")}
        openAccessibilityLabel="메모.txt"
        removeAccessibilityLabel="파일 첨부 해제"
      >
        <span>메모</span>
      </AttachmentPill>
    ),
    {},
  );
  const remove = button("파일 첨부 해제");
  const hidden = () => remove.classList.contains("opacity-0");
  expect(hidden()).toBe(true);
  hover(button("메모.txt"), true);
  expect(hidden()).toBe(false);
  press(button("메모.txt"));
  press(remove);
  expect(pressed).toEqual(["open", "remove"]);
  hover(button("메모.txt"), false);
  expect(hidden()).toBe(true);
  hover(remove, true);
  expect(hidden()).toBe(false);
});

test("without a fine pointer the remove button stays in view, and a locked pill takes no press", () => {
  mouse = false;
  const locked = signal(false);
  mountView(
    () => (
      <AttachmentPill
        onOpen={() => {}}
        onRemove={() => {}}
        openAccessibilityLabel="열기"
        removeAccessibilityLabel="지우기"
        disabled={locked}
      >
        <span />
      </AttachmentPill>
    ),
    {},
  );
  expect(button("지우기").classList.contains("opacity-0")).toBe(false);
  locked.set(true);
  expect((button("열기") as HTMLButtonElement).disabled).toBe(true);
  expect((button("지우기") as HTMLButtonElement).disabled).toBe(true);
});

test("a thumbnail is an empty field until its image can be shown, and lets the image go", async () => {
  const view = mountView(() => <AttachmentThumbnail metadata={kept("shot")} />, {});
  expect(view.container.querySelector("div.size-12.bg-field")).not.toBeNull();
  await settle();
  const image = view.container.querySelector("img");
  expect(image?.getAttribute("src")).toBe("blob:shot");
  expect(image?.getAttribute("draggable")).toBe("false");
  view.unmount();
  await settle();
  expect(store.released).toEqual(["blob:shot"]);
});

test("the viewer shows the image named, larger, and closes by its button or its backdrop", async () => {
  const source = signal<ImageViewerSource | null>(null);
  const closed = vi.fn(() => source.set(null));
  mountView(() => <ImageViewer source={source} onClose={closed} />, {});
  expect(dialog()).toBeNull();
  source.set({ type: "attachment", metadata: kept("chart") });
  await settle();
  expect(dialog()).not.toBeNull();
  expect(screen.getByRole("img", { name: "첨부한 이미지 보기" })).toBeTruthy();
  expect(document.querySelector('img[src="blob:chart"]')).not.toBeNull();
  press(button("이미지 닫기"));
  expect(closed).toHaveBeenCalledTimes(1);
  source.set({ type: "uri", uri: "https://example.com/plot.png" });
  await settle();
  expect(document.querySelector('img[src="https://example.com/plot.png"]')).not.toBeNull();
  press(screen.getByTestId("attachment-lightbox-backdrop"));
  expect(closed).toHaveBeenCalledTimes(2);
});

test("the image backdrop uses light icons on Android 15 and restores the current theme", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android 15");
  styleBars.mockClear();
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  const source = signal<ImageViewerSource | null>(null);
  const view = mountView(
    () => <ImageViewer source={source} onClose={() => source.set(null)} />,
    {},
  );
  try {
    root.classList.remove("dark");
    source.set({ type: "attachment", metadata: kept("chart") });
    await settle();
    expect(styleBars).toHaveBeenLastCalledWith({ style: "DARK" });
    press(button("이미지 닫기"));
    expect(styleBars).toHaveBeenLastCalledWith({ style: "LIGHT" });
    source.set({ type: "attachment", metadata: kept("chart") });
    root.classList.add("dark");
  } finally {
    view.unmount();
    root.classList.toggle("dark", dark);
  }
  expect(styleBars).toHaveBeenLastCalledWith({ style: "DARK" });
});

test("an image the device cannot read says so in the viewer", async () => {
  store.missing.add("lost");
  vi.spyOn(console, "error").mockImplementation(() => {});
  mountView(
    () => (
      <ImageViewer
        source={() => ({ type: "attachment", metadata: kept("lost") })}
        onClose={() => {}}
      />
    ),
    {},
  );
  await settle();
  expect(screen.getByText("이미지를 열지 못했습니다")).toBeTruthy();
});

test("a sent image opens larger from its thumbnail; a sent file is only its name and type", async () => {
  mountView(
    () => (
      <>
        <SentImagePill image={kept("sent")} />
        <SentAttachmentPill
          attachment={{
            type: "uploaded_file",
            id: "upload-1",
            fileName: "로그.txt",
            mimeType: "text/plain",
            size: 4,
            path: "/tmp/uploads/로그.txt",
          }}
        />
      </>
    ),
    {},
  );
  press(button("첨부한 이미지 보기"));
  await settle();
  expect(dialog()).not.toBeNull();
  expect(screen.getByText("로그.txt")).toBeTruthy();
  expect(screen.getByText("TXT")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /로그\.txt/ })).toBeNull();
});

test("a sent external text attachment shows its provider label beside the issue identifier", () => {
  const content = getAgentAttachmentPillContent({
    type: "text",
    mimeType: "text/plain",
    title: "Replayed issue",
    text: "Selected issue context",
    externalResource: {
      provider: "linear",
      providerLabel: "Linear issue",
      resourceType: "issue",
      id: "release-review",
      identifier: "OPS-32",
      title: "Confirm release output",
      url: "https://linear.app/example/issue/OPS-32",
    },
  });
  expect(content).toMatchObject({
    title: "Confirm release output",
    subtitle: "Linear issue OPS-32",
  });
});

test("issues, change requests and their checks are named in Korean, titles as sent", () => {
  const issue = getAgentAttachmentPillContent({
    type: "forge_issue",
    mimeType: "application/stoa-forge-issue",
    forge: "github",
    number: 43,
    title: "다시 연결",
    url: "https://github.com/example/repo/issues/43",
  });
  const check = getWorkspaceAttachmentPillContent({
    kind: "github.pull_request_check",
    id: "checks-19",
    title: "Build",
    text: "실행 로그",
  });
  const review = getWorkspaceAttachmentPillContent({
    kind: "forge.change_request_review",
    id: "review-2",
    title: "Approve",
    text: "LGTM",
  });
  expect(issue).toMatchObject({ title: "다시 연결", subtitle: "이슈 #43" });
  expect(check).toMatchObject({ title: "Build", subtitle: "검사 로그" });
  expect(review).toMatchObject({ title: "Approve", subtitle: "리뷰" });
});
