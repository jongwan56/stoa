import { conflictNotice, FileEditor } from "@stoa/agent-core/file-editor";
import { FileHandle } from "@stoa/agent-core/file-handle";
import { afterEach, describe, expect, test } from "vitest";
import { HostDisk } from "./host-disk";

const PATH = "src/main.rs";
const settle = () => new Promise<void>((done) => setTimeout(done, 0));
const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

/** An editor on `PATH` holding `content` (none for a missing file). */
async function editing(content: string | Uint8Array | null = "fn main() {}\n") {
  const disk = new HostDisk();
  if (content !== null) disk.put(PATH, content);
  const handle = new FileHandle(disk, { cwd: "/work", path: PATH }, `/work/${PATH}`);
  handle.follow(true);
  await settle();
  const editor = new FileEditor({ file: handle.file });
  editor.open();
  await settle();
  closing.push(() => {
    editor.dispose();
    handle.dispose();
  });
  return {
    disk,
    handle,
    editor,
    state: () => editor.state(),
  };
}

describe("opening", () => {
  test("a readable file opens clean with its text", async () => {
    const { state } = await editing("fn main() {}\n");
    expect(state()).toMatchObject({ status: "clean", content: "fn main() {}\n", modified: false });
  });

  test("removal during the first read ends loading and a restored file opens", async () => {
    const disk = new HostDisk();
    disk.put(PATH, "initial");
    const handle = new FileHandle(disk, { cwd: "/work", path: PATH }, `/work/${PATH}`);
    handle.follow(true);
    await settle();
    const editor = new FileEditor({ file: handle.file });
    const read = handle.file.textVersion;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    handle.file.textVersion = async () => {
      const initial = await read();
      await pending;
      return initial;
    };
    editor.open();
    await settle();
    disk.remove(PATH);
    await settle();
    finish();
    await settle();
    expect(editor.state().status).toBe("failed");
    handle.file.textVersion = read;
    disk.put(PATH, "restored");
    await settle();
    expect(editor.state()).toMatchObject({ status: "clean", content: "restored" });
    handle.dispose();
  });

  test("a file that cannot be read fails to open, and saying so keeps the reason", async () => {
    const { state } = await editing(null);
    expect(state()).toMatchObject({ status: "failed", error: "ENOENT: no such file" });
  });
});

describe("editing and saving", () => {
  test("an edit is unsaved until saved or reverted to the disk text", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("b\n");
    await settle();
    expect(disk.written).toEqual([]);
    expect(state()).toMatchObject({ status: "dirty", modified: true });
    editor.edit("a\n");
    expect(state()).toMatchObject({ status: "clean", modified: false });
  });

  test("saving writes the latest text once", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("ab\n");
    editor.edit("abc\n");
    expect(await editor.save()).toBe(true);
    expect(disk.written).toEqual(["abc\n"]);
    expect(state()).toMatchObject({ status: "clean", content: "abc\n" });
  });

  test("typing during a save leaves the newer text unsaved until saved again", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("first\n");
    const saving = editor.save();
    editor.edit("second\n");
    expect(state().status).toBe("saving");
    expect(await saving).toBe(false);
    expect(disk.written).toEqual(["first\n"]);
    expect(state()).toMatchObject({ status: "dirty", content: "second\n" });
  });

  test("undo to the original during a save stays guarded until finishSaving writes it back", async () => {
    const { disk, editor, state } = await editing("a");
    editor.edit("b");
    const writing = editor.save();
    editor.edit("a");
    expect(state().modified).toBe(true);
    expect(await editor.finishSaving()).toBe(true);
    await writing;
    expect(disk.written).toEqual(["b", "a"]);
    expect(state().modified).toBe(false);
  });

  test("CRLF line breaks and a byte order mark survive an edit", async () => {
    const { disk, editor, state } = await editing(new TextEncoder().encode("\uFEFFone\r\ntwo\r\n"));
    expect(state()).toMatchObject({ content: "one\r\ntwo\r\n", lineBreak: "\r\n" });
    editor.edit("one\r\n");
    await editor.save();
    expect(disk.text(PATH)).toBe("\uFEFFone\r\n");
  });

  test("a save the Host refuses keeps the text and can be tried again", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("b\n");
    disk.refuseNextSave("ENOSPC: no space left on device");
    expect(await editor.save()).toBe(false);
    expect(state()).toMatchObject({
      status: "error",
      content: "b\n",
      error: "ENOSPC: no space left on device",
    });
    expect(await editor.save()).toBe(true);
    expect(state().status).toBe("clean");
    expect(disk.text(PATH)).toBe("b\n");
  });

  test("disposing does not flush unsaved edits to disk", async () => {
    const { disk, editor, handle } = await editing("a\n");
    editor.edit("b\n");
    editor.dispose();
    handle.dispose();
    await settle();
    expect(disk.written).toEqual([]);
    expect(disk.text(PATH)).toBe("a\n");
  });
});

describe("the disk changing", () => {
  test("an editor without edits takes the new text and its line break", async () => {
    const { disk, state } = await editing("a\n");
    disk.put(PATH, "x\r\ny\r\n");
    await settle();
    expect(state()).toMatchObject({ status: "clean", content: "x\r\ny\r\n", lineBreak: "\r\n" });
  });

  test("edits over a changed file are a conflict that overwriting resolves", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("mine\n");
    disk.put(PATH, "theirs\n");
    await settle();
    expect(state()).toMatchObject({ status: "conflict", content: "mine\n" });
    expect(conflictNotice(state())).toEqual({ kind: "changed", canOverwrite: true });
    await editor.overwrite();
    expect(disk.text(PATH)).toBe("mine\n");
    expect(state()).toMatchObject({ status: "clean", conflict: null });
  });

  test("reloading over a conflict takes the disk's text", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("mine\n");
    disk.put(PATH, "theirs\n");
    await settle();
    await editor.reload();
    expect(state()).toMatchObject({ status: "clean", content: "theirs\n" });
  });

  test("a removed file is a conflict that keeps the text and offers no overwrite", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("mine\n");
    disk.remove(PATH);
    await settle();
    expect(state()).toMatchObject({ status: "conflict", content: "mine\n" });
    expect(conflictNotice(state())).toEqual({ kind: "deleted" });
    await editor.overwrite();
    expect(disk.text(PATH)).toBeNull();
  });

  test("a change the Pane did not hear of is found when saving", async () => {
    const { disk, handle, editor, state } = await editing("a\n");
    handle.follow(false);
    disk.put(PATH, "theirs\n");
    editor.edit("mine\n");
    expect(await editor.save()).toBe(false);
    expect(state()).toMatchObject({ status: "conflict", conflict: "changed" });
    expect(disk.text(PATH)).toBe("theirs\n");
  });

  test("a change reported during a save is looked at once the save is done", async () => {
    const { disk, editor, state } = await editing("a\n");
    editor.edit("mine\n");
    const saving = editor.save();
    disk.put(PATH, "theirs\n");
    await saving;
    await settle();
    expect(state()).toMatchObject({ status: "conflict", conflict: "changed" });
  });

  test("the editor's own save heard back from the disk is no conflict", async () => {
    const { editor, state } = await editing("a\n");
    editor.edit("b\n");
    await editor.save();
    editor.edit("bc\n");
    await settle();
    expect(state().status).toBe("dirty");
  });
});
