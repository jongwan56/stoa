import { expect, test } from "bun:test";

import { configOverlay, firstCodeSigningIdentity } from "./desktop-build";

test("selects the first valid macOS code-signing identity", () => {
  expect(
    firstCodeSigningIdentity(`
  1) A51C4DF406F0CCFA1F346B6BC10907FE094A17B4 "Local Code Signing"
  2) 0123456789ABCDEF0123456789ABCDEF01234567 "Second Identity"
     2 valid identities found
`),
  ).toBe("A51C4DF406F0CCFA1F346B6BC10907FE094A17B4");
});

test("rejects output without a valid identity", () => {
  expect(firstCodeSigningIdentity("0 valid identities found")).toBeNull();
});

test("passes a release build's version and another distribution's identity to Tauri", () => {
  expect(configOverlay({})).toEqual({});
  expect(configOverlay({ STOA_RELEASE_VERSION: " 0.2.90-alpha.1 " })).toEqual({
    version: "0.2.90-alpha.1",
  });
  const official = configOverlay({ STOA_DISTRIBUTION: "distribution/official.json" });
  expect(Object.keys(official).sort()).toEqual(["identifier", "plugins"]);
  expect(
    configOverlay({
      STOA_DISTRIBUTION: "distribution/official.json",
      STOA_RELEASE_VERSION: "1.0.0",
    }),
  ).toEqual({ ...official, version: "1.0.0" });
});
