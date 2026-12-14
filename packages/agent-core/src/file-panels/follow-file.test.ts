import { FileDeletedError, followFile } from "@stoa/agent-core/file-access";
import { FileHandle } from "@stoa/agent-core/file-handle";
import { root } from "@stoa/view/reactive";
import { expect, test } from "vitest";
import { HostDisk } from "./host-disk";

const settle = () => new Promise<void>((done) => setTimeout(done, 0));

test("a file's text is read again as it changes, until it is removed or the reader goes", async () => {
  const disk = new HostDisk();
  disk.put("log.txt", "one");
  const handle = new FileHandle(disk, { cwd: "/work", path: "log.txt" }, "/work/log.txt");
  handle.follow(true);
  await settle();
  const [reading, stop] = root(
    (dispose) => [followFile(handle.file, (file) => file.text()), dispose] as const,
  );
  expect(reading()).toEqual({ status: "loading" });
  await settle();
  expect(reading()).toEqual({ status: "ready", value: "one" });

  disk.put("log.txt", "two");
  // The last text stays until the new one is read.
  expect(reading()).toEqual({ status: "ready", value: "one" });
  await settle();
  expect(reading()).toEqual({ status: "ready", value: "two" });

  disk.remove("log.txt");
  await settle();
  const removed = reading();
  expect(removed.status === "failed" && removed.error).toBeInstanceOf(FileDeletedError);

  stop();
  disk.put("log.txt", "three");
  await settle();
  expect(reading().status).toBe("failed");
  handle.dispose();
});
