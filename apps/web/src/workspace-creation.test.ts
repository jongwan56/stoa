import { describe, expect, test } from "vitest";
import { nextWorkspaceName } from "./workspace-creation";

describe("automatic workspace names", () => {
  test("uses the first available numbered name", () => {
    expect(nextWorkspaceName([])).toBe("Workspace 1");
    expect(nextWorkspaceName(["Workspace 1", "Personal", "Workspace 3"])).toBe("Workspace 2");
  });

  test("ignores names that only resemble generated names", () => {
    expect(nextWorkspaceName(["Workspace", "Workspace 01", "Workspace 1 notes"])).toBe(
      "Workspace 1",
    );
  });
});
