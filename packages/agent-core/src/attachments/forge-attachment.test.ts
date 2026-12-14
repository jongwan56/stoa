import { forgeItemForAgent } from "@stoa/agent-core/forge-attachment";
import type { ForgeSearchItem } from "@stoa/agent-protocol/pane-wire";
import { describe, expect, test } from "vitest";

const change: ForgeSearchItem = {
  kind: "change_request",
  number: 12,
  title: "Fix the build",
  body: "",
  url: "https://gitlab.com/team/app/-/merge_requests/12",
  state: "open",
  labels: [],
  forge: "gitlab",
  projectPath: "team/app",
  baseRefName: "main",
  headRefName: "fix-build",
};

const issue: ForgeSearchItem = {
  kind: "issue",
  number: 4,
  title: "Crash on start",
  body: "Steps to reproduce",
  url: "https://github.com/team/app/issues/4",
  state: "open",
  labels: ["bug"],
};

describe("a forge search result in a prompt", () => {
  test("names its forge, project and branches", () => {
    expect(forgeItemForAgent(change)).toEqual({
      type: "forge_change_request",
      mimeType: "application/stoa-forge-change-request",
      number: 12,
      title: "Fix the build",
      url: change.url,
      forge: "gitlab",
      projectPath: "team/app",
      baseRefName: "main",
      headRefName: "fix-build",
    });
    expect(forgeItemForAgent(issue)).toEqual({
      type: "forge_issue",
      mimeType: "application/stoa-forge-issue",
      number: 4,
      title: "Crash on start",
      body: "Steps to reproduce",
      url: issue.url,
      forge: "github",
    });
  });
});
