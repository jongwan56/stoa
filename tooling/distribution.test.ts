import { expect, test } from "bun:test";

import { join } from "node:path";

import {
  type Distribution,
  desktopConfig,
  distributionPath,
  officialLiterals,
  repositoryRoot,
} from "./distribution";

const example: Distribution = {
  appId: "com.example.stoa",
  appLinkOrigin: "https://stoa.example.com",
  appUrlScheme: "example-stoa",
  androidSigningCertificates: ["AB:CD:EF"],
  daemonReleasePublicKey: "daemon.pem",
  desktopSigningTeam: "TEAM123456",
  desktopUpdaterPublicKey: "UpdaterKey",
  releaseRepository: "example/stoa",
  serviceOrigin: "https://relay.example.com",
};

test("every value that identifies a distribution is kept out of other files", () => {
  const literals = officialLiterals(
    example,
    "-----BEGIN PUBLIC KEY-----\nDaemonKey=\n-----END PUBLIC KEY-----\n",
  );
  expect(literals.sort()).toEqual(
    [
      "com.example.stoa",
      "stoa.example.com",
      "ab:cd:ef",
      "abcdef",
      "daemonkey=",
      "team123456",
      "updaterkey",
      "example/stoa",
      "relay.example.com",
    ].sort(),
  );
});

test("the Desktop registers the distribution's own URL scheme", () => {
  expect(desktopConfig(example)).toEqual({
    identifier: "com.example.stoa",
    plugins: {
      updater: { pubkey: "UpdaterKey" },
      "deep-link": { desktop: { schemes: ["example-stoa"] } },
    },
  });
});

test("a distribution's config is a file directly in distribution/", () => {
  expect(distributionPath({})).toBe(join(repositoryRoot, "distribution/official.json"));
  expect(distributionPath({ STOA_DISTRIBUTION: " distribution/mine.json " })).toBe(
    join(repositoryRoot, "distribution/mine.json"),
  );
  // Elsewhere it is missing from the Server image and resolves differently in each build tool.
  for (const chosen of [
    "mine.json",
    "forks/mine.json",
    "/forks/mine.json",
    "distribution/../mine.json",
    "distribution/forks/mine.json",
    "distribution/.json",
  ]) {
    expect(() => distributionPath({ STOA_DISTRIBUTION: chosen })).toThrow(
      "must name a .json file directly in distribution/",
    );
  }
});
