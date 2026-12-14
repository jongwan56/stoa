import { expect, it, vi } from "vitest";
const download = vi.hoisted(() => vi.fn());
vi.mock("@capacitor/core", async (original) => ({
  ...(await original<typeof import("@capacitor/core")>()),
  registerPlugin: () => ({ download }),
}));
import { startAndroidDownload } from "./native-bridge";
it("refuses a reply that is not a tracked download", async () => {
  for (const reply of [undefined, null, {}]) {
    download.mockResolvedValueOnce(reply);
    await expect(
      startAndroidDownload({ url: "https://stoa.example.com/test", fileName: "test.apk" }),
    ).rejects.toThrow("Android download reply is invalid");
  }
});
it("returns the tracked download", async () => {
  const item = { id: "42", status: 1 };
  download.mockResolvedValueOnce(item);
  await expect(
    startAndroidDownload({ url: "https://stoa.example.com/test", fileName: "test.apk" }),
  ).resolves.toEqual(item);
});
