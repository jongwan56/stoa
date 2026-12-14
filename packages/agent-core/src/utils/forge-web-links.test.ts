import {
  buildForgeBlobUrl,
  buildForgeBranchTreeUrl,
  buildForgeChecksUrl,
  buildForgeReferenceUrl,
} from "@stoa/agent-core/forge-web-links";
import { parseGitRemote } from "@stoa/agent-core/git-address";
import { describe, expect, test } from "vitest";

describe("reading a Git remote", () => {
  test("takes the host and repository from the scp form and from URLs", () => {
    expect(parseGitRemote("git@GitHub.com.:team/app.git")).toEqual({
      scheme: "scp",
      host: "github.com",
      path: "team/app",
    });
    expect(parseGitRemote("ssh://git@forge.example.test:2222/team/app/")).toEqual({
      scheme: "ssh",
      host: "forge.example.test",
      path: "team/app",
      port: "2222",
    });
    expect(parseGitRemote("https://gitlab.com:443/group/sub%20group/app.git")).toEqual({
      scheme: "https",
      host: "gitlab.com",
      path: "group/sub group/app",
    });
  });

  test("refuses what does not name a host and a repository", () => {
    expect(parseGitRemote("   ")).toBeNull();
    expect(parseGitRemote("file:///srv/app.git")).toBeNull();
    expect(parseGitRemote("https://github.com/")).toBeNull();
    expect(parseGitRemote("https://github.com/%E0%A4%A")).toBeNull();
    expect(parseGitRemote("../app")).toBeNull();
  });
});

describe("links into a forge's web pages", () => {
  test("open a public forge's site over https whatever the remote's transport", () => {
    const remoteUrl = "ssh://git@ssh.github.com:443/team/app.git";
    expect(buildForgeBranchTreeUrl("github", { remoteUrl, branch: "main" })).toBe(
      "https://github.com/team/app/tree/main",
    );
    expect(
      buildForgeBlobUrl("github", {
        remoteUrl,
        branch: "main",
        path: "./src//app.ts",
        lineStart: 3,
        lineEnd: 7,
      }),
    ).toBe("https://github.com/team/app/blob/main/src/app.ts#L3-L7");
    expect(
      buildForgeBlobUrl("github", { remoteUrl, branch: "main", path: "a.ts", lineStart: 3 }),
    ).toBe("https://github.com/team/app/blob/main/a.ts#L3");
  });

  test("keep a self-hosted forge's scheme, port and nested repository", () => {
    const remoteUrl = "http://forge.example.test:8080/team/core/stoa.git";
    expect(
      buildForgeBlobUrl("gitlab", {
        remoteUrl,
        branch: "topic/file changes",
        path: "docs/hello world.md",
        lineStart: 10,
        lineEnd: 15,
      }),
    ).toBe(
      "http://forge.example.test:8080/team/core/stoa/-/blob/topic/file%20changes/docs/hello%20world.md#L10-15",
    );
    expect(buildForgeReferenceUrl("gitlab", { remoteUrl, sigil: "!", number: 42 })).toBe(
      "http://forge.example.test:8080/team/core/stoa/-/merge_requests/42",
    );
  });

  test("never lead out of the repository or to a detached head", () => {
    const remoteUrl = "git@gitlab.com:team/app.git";
    expect(
      buildForgeBlobUrl("gitlab", { remoteUrl, branch: "main", path: "../outside" }),
    ).toBeNull();
    expect(buildForgeBranchTreeUrl("gitlab", { remoteUrl, branch: "HEAD" })).toBeNull();
    expect(
      buildForgeReferenceUrl("gitlab", { remoteUrl, repo: "../other", sigil: "#", number: 1 }),
    ).toBeNull();
  });

  test("follow each forge's marks for issues and change requests", () => {
    const remoteUrl = "https://codeberg.org/team/app";
    expect(buildForgeReferenceUrl("codeberg", { remoteUrl, sigil: "!", number: 5 })).toBe(
      "https://codeberg.org/team/app/pulls/5",
    );
    expect(buildForgeReferenceUrl("forgejo", { remoteUrl, sigil: "#", number: 5 })).toBe(
      "https://codeberg.org/team/app/issues/5",
    );
    const github = "git@github.com:team/app.git";
    expect(buildForgeReferenceUrl("github", { remoteUrl: github, sigil: "#", number: 9 })).toBe(
      "https://github.com/team/app/issues/9",
    );
    expect(
      buildForgeReferenceUrl("github", { remoteUrl: github, sigil: "!", number: 9 }),
    ).toBeNull();
    expect(
      buildForgeReferenceUrl("github", { remoteUrl: github, sigil: "#", number: 0 }),
    ).toBeNull();
  });

  test("reach a change request's checks only where the forge has that page", () => {
    expect(buildForgeChecksUrl("github", "https://github.com/team/app/pull/3/")).toBe(
      "https://github.com/team/app/pull/3/checks",
    );
    expect(buildForgeChecksUrl("gitlab", "https://gitlab.com/team/app/-/merge_requests/3")).toBe(
      "https://gitlab.com/team/app/-/merge_requests/3/pipelines",
    );
    expect(buildForgeChecksUrl("gitea", "https://gitea.com/team/app/pulls/3")).toBeNull();
  });
});
