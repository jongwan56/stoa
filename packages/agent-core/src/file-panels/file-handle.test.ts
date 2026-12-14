import { FileConflictError, FileDeletedError } from "@stoa/agent-core/file-access";
import { FileHandle, type HostFiles } from "@stoa/agent-core/file-handle";
import { effect, root } from "@stoa/view/reactive";
import { afterEach, describe, expect, test } from "vitest";
import { HostDisk } from "./host-disk";

const PATH = "notes/plan.md";
const settle = () => new Promise<void>((done) => setTimeout(done, 0));
const handles: FileHandle[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.dispose();
});

/** A handle on `PATH` of a disk holding `content` (none for a missing file), observed. */
async function opened(content: string | Uint8Array | null = "# Plan\n", session?: HostFiles) {
  const disk = new HostDisk();
  if (content !== null) disk.put(PATH, content);
  const handle = new FileHandle(session ?? disk, { cwd: "/work", path: PATH }, `/work/${PATH}`);
  handles.push(handle);
  handle.follow(true);
  await settle();
  const events: string[] = [];
  handle.file.onChange((event) => events.push(event.type));
  return { disk, handle, file: handle.file, events };
}

describe("what the Pane knows of the file", () => {
  test("the Host's report names the file's kind and facts before its contents are read", async () => {
    const { handle, file } = await opened("# Plan\n");
    expect(handle.state()).toMatchObject({ status: "ready", kind: "text", size: 7 });
    expect(file).toMatchObject({
      path: `/work/${PATH}`,
      name: "plan.md",
      extension: "md",
      size: 7,
      mimeType: "text/plain",
    });
  });

  test("a file missing from the start reads as missing", async () => {
    const { handle } = await opened(null);
    expect(handle.state()).toEqual({ status: "missing" });
  });

  test("a failure to watch shows the failure, and retrying watches again", async () => {
    const disk = new HostDisk();
    disk.put(PATH, "x");
    let failing = true;
    const session: HostFiles = {
      read: (target) => disk.read(target),
      write: (target, content, over) => disk.write(target, content, over),
      previewUrl: () => disk.previewUrl(),
      watch: (target, report) =>
        failing ? Promise.reject(new Error("socket closed")) : disk.watch(target, report),
    };
    const { handle } = await opened(null, session);
    expect(handle.state()).toEqual({ status: "failed", message: "socket closed" });
    failing = false;
    handle.retry();
    await settle();
    expect(handle.state()).toMatchObject({ status: "ready", size: 1 });
  });

  test("readers of the state and the file's facts follow new versions", async () => {
    const { disk, handle, file } = await opened("a");
    const sizes: number[] = [];
    const statuses: string[] = [];
    const stop = root((dispose) => {
      effect(() => {
        sizes.push(file.size);
        statuses.push(handle.state().status);
      });
      return dispose;
    });
    disk.put(PATH, "abc");
    stop();
    expect(sizes).toEqual([1, 3]);
    expect(statuses).toEqual(["ready", "ready"]);
  });
});

describe("changes made by someone else", () => {
  test("each new version is announced once; the Pane's own reads and writes are not", async () => {
    const { disk, file, events } = await opened();
    await file.text();
    await file.saveText("mine\n");
    expect(events).toEqual([]);
    const restore = disk.put(PATH, "theirs\n");
    disk.put(PATH, "another\n");
    restore();
    restore();
    expect(events).toEqual(["changed", "changed", "changed"]);
  });

  test("a removal is announced once a read confirms it, and the last version stays shown", async () => {
    const { disk, handle, events } = await opened();
    disk.remove(PATH);
    await settle();
    expect(events).toEqual(["deleted"]);
    expect(handle.state()).toMatchObject({ status: "ready", kind: "text" });
    disk.put(PATH, "back\n");
    expect(events).toEqual(["deleted", "changed"]);
  });

  test("a file put back before the removal is confirmed is only a change", async () => {
    const { disk, events } = await opened();
    disk.remove(PATH);
    disk.put(PATH, "again\n");
    await settle();
    expect(events).toEqual(["changed"]);
  });

  test("a Pane that stopped watching hears of a change made meanwhile when it watches again", async () => {
    const { disk, handle, events } = await opened();
    handle.follow(false);
    expect(disk.watching()).toBe(0);
    disk.put(PATH, "edited elsewhere\n");
    expect(events).toEqual([]);
    handle.follow(true);
    await settle();
    expect(events).toEqual(["changed"]);
    expect(disk.watching()).toBe(1);
  });
});

describe("writing", () => {
  test("a read asked after a write sees what was written", async () => {
    const { disk, file } = await opened("one\n");
    await file.text();
    const writing = file.saveText("two\n");
    const reading = file.text();
    await writing;
    expect(await reading).toBe("two\n");
    expect(disk.text(PATH)).toBe("two\n");
    expect(file.size).toBe(4);
  });

  test.each([
    ["watched", true],
    ["not watched", false],
  ])("a write over a version the Pane did not read is refused while %s", async (_, watching) => {
    const { disk, handle, file } = await opened();
    await file.text();
    handle.follow(watching);
    disk.put(PATH, "theirs\n");
    await expect(file.saveText("mine\n")).rejects.toBeInstanceOf(FileConflictError);
    expect(disk.text(PATH)).toBe("theirs\n");
    await file.saveText("mine\n", { force: true });
    expect(disk.text(PATH)).toBe("mine\n");
  });

  test.each([false, true])(
    "a write never brings back a removed file (force: %s)",
    async (force) => {
      const { disk, handle, file } = await opened();
      await file.text();
      handle.follow(false);
      disk.remove(PATH);
      await expect(file.saveText("mine\n", { force })).rejects.toBeInstanceOf(FileDeletedError);
      expect(disk.text(PATH)).toBeNull();
    },
  );

  test("a byte order mark the file had is written back, and line breaks are left as they are", async () => {
    const { disk, file } = await opened(new TextEncoder().encode("﻿first\r\nsecond\r\n"));
    expect(await file.text()).toBe("first\r\nsecond\r\n");
    await file.saveText("first\r\n");
    expect(disk.text(PATH)).toBe("﻿first\r\n");
  });

  test("bytes are written as bytes", async () => {
    const { disk, file } = await opened(new Uint8Array([0, 1]));
    await file.bytes();
    await file.saveBytes(new Uint8Array([9, 9, 9]));
    expect(disk.written).toEqual(["bytes:3"]);
  });

  test("a refusal reads in the App's words when the Host names its kind, in the Host's otherwise", async () => {
    const { disk, file } = await opened();
    await file.text();
    disk.refuseNextSave("too big", { kind: "files.tooLargeToEdit" });
    await expect(file.saveText("x")).rejects.toThrow("파일이 너무 커서 편집할 수 없습니다");
    disk.refuseNextSave("EACCES: permission denied");
    await expect(file.saveText("x")).rejects.toThrow("EACCES: permission denied");
  });
});

test("one preview URL is made per version, the old one released when replaced and on close", async () => {
  const { disk, handle, file } = await opened();
  const first = await file.previewUrl();
  expect(await file.previewUrl()).toBe(first);
  disk.put(PATH, "redrawn\n");
  const second = await file.previewUrl();
  expect(second).not.toBe(first);
  expect(disk.urls).toEqual({ made: [first, second], released: [first] });
  handle.dispose();
  expect(disk.urls.released).toEqual([first, second]);
});
