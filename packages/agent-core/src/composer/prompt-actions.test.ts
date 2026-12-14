import type { KeptAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import { UPLOAD_LIMIT_BYTES } from "@stoa/agent-core/file-formats";
import { createPaneModel, type PaneModel } from "@stoa/agent-core/pane-model";
import {
  cancelTurn,
  keepPickedImages,
  openAttachment,
  type PromptHost,
  queuePrompt,
  type SendPromptInput,
  sendPrompt,
  sendQueuedNow,
  takeQueuedForEditing,
  uploadFiles,
  withoutAttachment,
} from "@stoa/agent-core/prompt-actions";
import { createUserMessage } from "@stoa/agent-core/transcript";
import type { ForgeSearchItem, UploadedFileAttachment } from "@stoa/agent-protocol/pane-wire";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// What the Composer does with a prompt reaches the agent as the CLI would get it: once, with its
// attachments, joining the running turn only when it steers.

const agentId = "pane";
let model: PaneModel;
const rows = () => model.conversation(agentId).tail();
const live = () => model.conversation(agentId).head();
const queued = () => model.queue.read(agentId);
const queue = () => ({ queue: model.queue, agentId });

beforeEach(() => {
  model = createPaneModel("stoa:pane");
});
afterEach(() => model.dispose());

const screenshot: KeptAttachment = {
  id: "shot",
  storageKey: "shot",
  storageType: "web-indexeddb",
  mimeType: "image/png",
  fileName: "shot.png",
  createdAt: Date.UTC(2026, 10, 22),
};
const image = { kind: "image", metadata: screenshot } as const;
const pullRequest: ForgeSearchItem = {
  kind: "change_request",
  title: "Retry uploads",
  number: 7,
  url: "https://github.com/example/app/pull/7",
  state: "open",
  body: "Retries a failed upload",
  labels: [],
  baseRefName: "main",
  headRefName: "retry",
};
const review = {
  kind: "review",
  reviewDraftKey: "draft",
  commentCount: 1,
  attachment: {
    type: "review",
    mimeType: "application/stoa-review",
    cwd: "/app",
    mode: "uncommitted",
    baseRef: null,
    comments: [
      {
        filePath: "src/upload.ts",
        side: "new",
        lineNumber: 4,
        body: "Back off between tries",
        context: {
          hunkHeader: "@@ -3,1 +3,1 @@",
          targetLine: { type: "add", content: "retry();", oldLineNumber: null, newLineNumber: 4 },
          lines: [{ type: "add", content: "retry();", oldLineNumber: null, newLineNumber: 4 }],
        },
      },
    ],
  },
} satisfies TrayAttachment;

function host() {
  return {
    sendAgentMessage: vi.fn<PromptHost["sendAgentMessage"]>().mockResolvedValue(undefined),
    uploadFile: vi.fn<PromptHost["uploadFile"]>(),
  };
}

function send(client: PromptHost, input: Partial<SendPromptInput> = {}) {
  return sendPrompt({
    client,
    agentId,
    text: "Retry the upload",
    attachments: [],
    encodeImages: async (images) => images.map(({ id, mimeType }) => ({ data: id, mimeType })),
    submission: model.submissions,
    ...input,
  });
}

describe("sending a prompt", () => {
  test("shows it at once with its attachments and sends the same to the Host", async () => {
    const client = host();
    const change = { kind: "forge_change_request", item: pullRequest } as const;
    await send(client, { attachments: [image, change] });
    const [pane, words, wire] = client.sendAgentMessage.mock.calls[0] ?? [];
    expect([pane, words]).toEqual([agentId, "Retry the upload"]);
    expect(wire?.images).toEqual([{ data: "shot", mimeType: "image/png" }]);
    expect(wire?.attachments).toMatchObject([
      { type: "forge_change_request", number: 7, url: pullRequest.url, forge: "github" },
    ]);
    expect(wire).not.toHaveProperty("activeTurnBehavior");
    expect(rows()).toMatchObject([
      {
        kind: "user_message",
        text: "Retry the upload",
        images: [screenshot],
        attachments: wire?.attachments,
        clientMessageId: wire?.messageId,
      },
    ]);
  });

  test("sends a review as itself", async () => {
    const client = host();
    await send(client, { attachments: [review] });
    expect(client.sendAgentMessage.mock.calls[0]?.[2]).toMatchObject({
      images: [],
      attachments: [review.attachment],
    });
  });

  test.each([
    ["steer", "turn-1", "turn-1"],
    ["interrupt", "turn-1", undefined],
  ] as const)("a %s prompt during turn %s joins turn %s", async (behavior, running, joined) => {
    const client = host();
    await send(client, { activeTurnBehavior: behavior, activeTurnId: running });
    expect(client.sendAgentMessage.mock.calls[0]?.[2].activeTurnBehavior).toBe(behavior);
    expect(rows()[0]?.turnId).toBe(joined);
  });

  test("joins a live answer that is still arriving instead of the record", async () => {
    const answer = { kind: "assistant_message", id: "a", text: "Working", timestamp: new Date() };
    model.conversation(agentId).applyStream({ tail: [], head: [answer as never] });
    await send(host());
    expect(live().map((row) => row.kind)).toEqual(["assistant_message", "user_message"]);
    expect(rows()).toEqual([]);
  });

  test("takes back only the refused prompt and passes the refusal on", async () => {
    const client = host();
    const earlier = createUserMessage({ messageId: "m0", text: "Earlier", timestamp: new Date() });
    model.conversation(agentId).applyStream({ tail: [earlier], head: [] });
    const refusal = new Error("The Host refused it");
    client.sendAgentMessage.mockImplementationOnce(async () => {
      expect(rows()).toHaveLength(2);
      throw refusal;
    });
    await expect(send(client)).rejects.toBe(refusal);
    expect(rows()).toEqual([earlier]);
  });

  test("keeps a prompt the agent's record already has when the reply is lost", async () => {
    const client = host();
    client.sendAgentMessage.mockImplementationOnce(async (_pane, _words, wire) => {
      const shown = rows()[0];
      if (shown?.kind !== "user_message") throw new Error("The prompt is not shown");
      model.conversation(agentId).applyStream({
        tail: [{ ...shown, messageId: "recorded" }],
        acknowledgedClientMessageIds: [wire.messageId],
      });
      throw new Error("The connection closed");
    });
    await expect(send(client, { activeTurnBehavior: "steer" })).rejects.toThrow("closed");
    expect(rows()).toMatchObject([{ messageId: "recorded" }]);
  });

  test("still reports a failure after the Pane closed", async () => {
    const client = host();
    const failure = new Error("The connection closed");
    client.sendAgentMessage.mockImplementationOnce(async () => {
      model.dispose();
      throw failure;
    });
    await expect(send(client)).rejects.toBe(failure);
  });
});

describe("the queue", () => {
  test("keeps a prompt trimmed, with its attachments, and nothing for blanks", () => {
    const prompt = queuePrompt({ ...queue(), text: "  run the tests  ", attachments: [review] });
    expect(queued()).toEqual([{ id: prompt?.id, text: "run the tests", attachments: [review] }]);
    expect(queuePrompt({ ...queue(), text: " \n", attachments: [] })).toBeNull();
    expect(queued()).toHaveLength(1);
  });

  test("gives a prompt back to edit with only the attachments the user added", () => {
    const prompt = queuePrompt({ ...queue(), text: "Fix it", attachments: [image, review] });
    if (!prompt) throw new Error("Not queued");
    expect(takeQueuedForEditing({ ...queue(), id: "gone" })).toBeNull();
    expect(takeQueuedForEditing({ ...queue(), id: prompt.id })).toEqual({
      text: "Fix it",
      attachments: [image],
    });
    expect(queued()).toEqual([]);
  });

  test("sends a prompt now once, out of the queue", async () => {
    const prompt = queuePrompt({ ...queue(), text: "Ship", attachments: [review] });
    if (!prompt) throw new Error("Not queued");
    const sent = vi.fn(async () => expect(queued()).toEqual([]));
    const now = { ...queue(), id: prompt.id, send: sent };
    expect(await sendQueuedNow(now)).toEqual({ status: "submitted" });
    expect(await sendQueuedNow(now)).toEqual({ status: "missing" });
    expect(sent).toHaveBeenCalledExactlyOnceWith({ text: "Ship", attachments: [review] });
  });

  test("puts a prompt that failed to send back at the front", async () => {
    const first = queuePrompt({ ...queue(), text: "First", attachments: [] });
    const second = queuePrompt({ ...queue(), text: "Second", attachments: [] });
    const cause = new Error("Host away");
    const result = await sendQueuedNow({
      ...queue(),
      id: first?.id ?? "",
      send: async () => {
        throw cause;
      },
    });
    expect(result.status === "failed" && result.cause).toBe(cause);
    expect(queued().map(({ id }) => id)).toEqual([first?.id, second?.id]);
  });
});

describe("attachments", () => {
  test("keeps the picked images, and none when the picker is cancelled", async () => {
    const keep = vi.fn(async () => screenshot);
    expect(await keepPickedImages(async () => null, keep)).toEqual([]);
    expect(keep).not.toHaveBeenCalled();
    const picked = { blob: new Blob(["png"]), mimeType: "image/png", fileName: "shot.png" };
    expect(await keepPickedImages(async () => [picked], keep)).toEqual([screenshot]);
    expect(keep).toHaveBeenCalledWith(picked);
  });

  test("releases a removed image's bytes and nothing for other attachments", () => {
    const release = vi.fn();
    const change = { kind: "forge_change_request", item: pullRequest } as const;
    expect(withoutAttachment([image, change], 1, release)).toEqual([image]);
    expect(release).not.toHaveBeenCalled();
    expect(withoutAttachment([image, change], 0, release)).toEqual([change]);
    expect(release).toHaveBeenCalledExactlyOnceWith([screenshot]);
  });

  test("opens an image larger, a review in its Pane and a change request outside", () => {
    const open = { image: vi.fn(), workspace: vi.fn(), external: vi.fn() };
    openAttachment(image, open);
    openAttachment(review, open);
    openAttachment({ kind: "forge_change_request", item: pullRequest }, open);
    expect(open.image).toHaveBeenCalledExactlyOnceWith(screenshot);
    expect(open.workspace).toHaveBeenCalledExactlyOnceWith(review);
    expect(open.external).toHaveBeenCalledExactlyOnceWith(pullRequest.url);
  });

  test("uploads a file after reading it and returns once the Host has it", async () => {
    const client = host();
    const bytes = new Uint8Array([1, 2, 3]);
    const stored: UploadedFileAttachment = {
      type: "uploaded_file",
      id: "f",
      fileName: "log.bin",
      path: "/uploads/log.bin",
      size: 3,
      mimeType: "application/octet-stream",
    };
    let read!: (bytes: Uint8Array) => void;
    client.uploadFile.mockResolvedValue({ requestId: "r", file: stored, error: null });
    const upload = uploadFiles(client, [
      {
        fileName: "log.bin",
        mimeType: "application/octet-stream",
        readBytes: () => new Promise((resolve) => (read = resolve)),
      },
    ]);
    expect(client.uploadFile).not.toHaveBeenCalled();
    read(bytes);
    expect(await upload).toEqual([{ kind: "file", attachment: stored }]);
    expect(client.uploadFile).toHaveBeenCalledWith({
      fileName: "log.bin",
      mimeType: "application/octet-stream",
      bytes,
    });
  });

  test.each(["too large", "unreadable"])("a %s file keeps the whole batch back", async (kind) => {
    const client = host();
    const file = (fileName: string, readBytes: () => Promise<Uint8Array>) => ({
      fileName,
      mimeType: "application/octet-stream",
      readBytes,
    });
    const upload = uploadFiles(client, [
      file("fine.bin", async () => new Uint8Array([1])),
      file("bad.bin", async () => {
        if (kind === "too large") return new Uint8Array(UPLOAD_LIMIT_BYTES + 1);
        throw new Error("Read failed");
      }),
    ]);
    await expect(upload).rejects.toThrow(
      kind === "too large" ? "bad.bin이 용량 제한 50MB을 초과합니다" : "Read failed",
    );
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  test("turns away a file the chooser reports too large before reading it", async () => {
    const readBytes = vi.fn(async () => new Uint8Array());
    const big = { fileName: "big.bin", mimeType: "", size: UPLOAD_LIMIT_BYTES + 1, readBytes };
    await expect(uploadFiles(host(), [big])).rejects.toThrow("big.bin");
    expect(readBytes).not.toHaveBeenCalled();
  });
});

describe("cancelling the turn", () => {
  const running = { agentId, running: true, cancelling: false, connected: true };

  test.each([{ running: false }, { cancelling: true }, { connected: false }])(
    "asks nothing of the Host when %o",
    (state) => {
      const cancelAgent = vi.fn();
      expect(cancelTurn({ ...running, ...state, client: { cancelAgent } })).toBeNull();
      expect(cancelAgent).not.toHaveBeenCalled();
      expect(cancelTurn({ ...running, client: null })).toBeNull();
    },
  );

  test.each([false, true])("passes on how the Host answered (refused: %s)", async (refused) => {
    const refusal = new Error("Cannot cancel");
    const cancelAgent = vi.fn(async () => {
      if (refused) throw refusal;
    });
    const asked = cancelTurn({ ...running, client: { cancelAgent } });
    if (refused) await expect(asked).rejects.toBe(refusal);
    else await expect(asked).resolves.toBeUndefined();
    expect(cancelAgent).toHaveBeenCalledExactlyOnceWith(agentId);
  });
});
