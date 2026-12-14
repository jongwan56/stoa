// @vitest-environment jsdom
import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import { signal } from "@stoa/view";
import { screen } from "@testing-library/dom";
import { afterEach, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { ComposerAttachmentTray, type PendingFileAttachment } from "./attachment-tray";
import type { ImageConversionState } from "./image-conversion";

vi.mock("@stoa/agent-core/pane-attachments", () => ({
  lendPreviewUrl: async (file: KeptAttachment) => `blob:${file.id}`,
  returnPreviewUrl: async () => {},
}));

afterEach(() => vi.restoreAllMocks());

const image = (id: string): TrayAttachment => ({
  kind: "image",
  metadata: {
    id,
    storageType: "web-indexeddb",
    storageKey: id,
    mimeType: "image/heic",
    createdAt: 0,
  },
});
const upload: TrayAttachment = {
  kind: "file",
  attachment: {
    type: "uploaded_file",
    id: "upload-1",
    fileName: "빌드 로그.txt",
    mimeType: "text/plain",
    size: 12,
    path: "/tmp/uploads/빌드 로그.txt",
  },
};
const lines: TrayAttachment = {
  kind: "workspace_file",
  path: "src/app/main.ts",
  selection: { kind: "line_range", startLine: 3, endLine: 8 },
};
const review: TrayAttachment = {
  kind: "review",
  reviewDraftKey: "draft-1",
  commentCount: 2,
  attachment: {
    type: "review",
    mimeType: "application/stoa-review",
    cwd: "/work",
    mode: "uncommitted",
    comments: [],
  } as unknown as Extract<TrayAttachment, { kind: "review" }>["attachment"],
};
const check: TrayAttachment = {
  kind: "github.pull_request_check",
  id: "check-1",
  title: "lint",
  text: "unused import",
};

function tray(
  initial: readonly TrayAttachment[],
  options: {
    pending?: readonly PendingFileAttachment[];
    conversions?: ReadonlyMap<string, ImageConversionState>;
  } = {},
) {
  const attachments = signal(initial);
  const pending = signal(options.pending ?? []);
  const conversions = signal(options.conversions ?? new Map());
  const opened: TrayAttachment[] = [];
  const removed: number[] = [];
  const view = mountView(
    () => (
      <ComposerAttachmentTray
        attachments={attachments}
        pendingFiles={pending}
        imageConversions={conversions}
        onOpen={(attachment) => opened.push(attachment)}
        onRemove={(index) => removed.push(index)}
      />
    ),
    {},
  );
  return { attachments, pending, conversions, opened, removed, view };
}

const named = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (element: Element) =>
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
const trayElement = () => document.querySelector('[data-testid="composer-attachment-tray"]');

test("an empty Composer has no tray; one appears with the first attachment or upload", () => {
  const { attachments, pending } = tray([]);
  expect(trayElement()).toBeNull();
  pending.set([
    {
      id: 1,
      file: {
        fileName: "큰 파일.zip",
        mimeType: "application/zip",
        readBytes: async () => new Uint8Array(),
      },
    },
  ]);
  const uploading = screen.getByTestId("composer-pending-file-attachment");
  expect(uploading.textContent).toContain("큰 파일.zip");
  expect(uploading.querySelector('[role="progressbar"]')).not.toBeNull();
  pending.set([]);
  expect(trayElement()).toBeNull();
  attachments.set([upload]);
  expect(trayElement()).not.toBeNull();
});

test("each kind of attachment is labelled for what it is and removed by its own button", () => {
  const { opened, removed } = tray([image("photo"), upload, lines, review, check]);
  expect(screen.getByTestId("composer-image-attachment-pill").getAttribute("aria-label")).toBe(
    "첨부한 이미지 보기",
  );
  expect(named("빌드 로그.txt").textContent).toContain("TXT");
  expect(named("main.ts").textContent).toContain("src/app/main.ts · 3-8");
  expect(named("첨부한 리뷰 보기").textContent).toContain("댓글 2개");
  expect(named("컨텍스트 첨부 열기").textContent).toContain("검사 로그");
  press(named("첨부한 리뷰 보기"));
  press(named("빌드 로그.txt"));
  expect(opened).toEqual([review]);
  press(named("이미지 첨부 해제"));
  press(screen.getAllByRole("button", { name: "파일 첨부 해제" })[1] as HTMLElement);
  press(named("리뷰 첨부 해제"));
  press(named("컨텍스트 첨부 제거"));
  expect(removed).toEqual([0, 2, 3, 4]);
});

test("a pill stays as attachments come and go before it, and removes from where it is now", async () => {
  const { attachments, removed } = tray([image("kept")]);
  await settle();
  const thumbnail = document.querySelector('img[src="blob:kept"]');
  expect(thumbnail).not.toBeNull();
  attachments.set([upload, image("kept")]);
  expect(document.querySelector('img[src="blob:kept"]')).toBe(thumbnail);
  press(named("이미지 첨부 해제"));
  expect(removed).toEqual([1]);
});

test("an image converted for its agent shows the work, the failure, or the format it became", async () => {
  const { conversions } = tray([image("heic")], {
    conversions: new Map([["heic", { status: "converting", from: "image/heic" }]]),
  });
  const pill = () => screen.getByTestId("composer-image-attachment-pill");
  expect(pill().getAttribute("aria-label")).toBe("첨부한 이미지 보기, 이미지를 바꾸는 중");
  expect(pill().querySelector('[role="progressbar"]')).not.toBeNull();
  conversions.set(
    new Map([["heic", { status: "converted", from: "image/heic", to: "image/jpeg" }]]),
  );
  await settle();
  expect(pill().getAttribute("aria-label")).toBe(
    "첨부한 이미지 보기, HEIC을(를) JPEG(으)로 바꿔 보냄",
  );
  expect(pill().textContent).toBe("JPEG");
  expect(pill().querySelector('img[src="blob:heic"]')).not.toBeNull();
  conversions.set(new Map([["heic", { status: "failed", from: "image/heic" }]]));
  expect(pill().getAttribute("aria-label")).toBe("첨부한 이미지 보기, 이미지를 바꾸지 못했습니다");
  expect(pill().querySelector(".lucide-image-off")).not.toBeNull();
});
