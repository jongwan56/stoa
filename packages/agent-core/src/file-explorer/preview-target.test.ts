import { explorerLocation, hostFileRead } from "@stoa/agent-core/host-file-location";
import { expect, test } from "vitest";

test.each([
  { path: "docs/new.md", workspaceRoot: "/work/release", cwd: "/work/release" },
  { path: "/work/release/docs/new.md", workspaceRoot: "/work/release", cwd: "/work/release" },
  { path: "/tmp/reference.md", workspaceRoot: "/work/release", cwd: "/" },
  { path: "~/Notes/reference.md", workspaceRoot: "/work/release", cwd: "~" },
  { path: "1-plan.md", workspaceRoot: "~/projects/handoff", cwd: "~/projects/handoff" },
  { path: "E:/reports/guide.md", workspaceRoot: "D:/checkout", cwd: "E:/" },
])("the Host receives $path within its $cwd scope", ({ path, workspaceRoot, cwd }) => {
  expect(hostFileRead(path, workspaceRoot)).toEqual({ cwd, path });
});

test.each([undefined, "work/checkout"])(
  "an unresolved workspace %j cannot bind a relative file",
  (workspaceRoot) => {
    expect(hostFileRead("docs/guide.md", workspaceRoot)).toBeNull();
  },
);

test.each([
  {
    workspaceRoot: "/work/release",
    path: "docs",
    expected: { cwd: "/work/release", path: "docs" },
  },
  {
    workspaceRoot: "/work/release",
    path: "/work/release/docs/",
    expected: { cwd: "/work/release", path: "docs" },
  },
  {
    workspaceRoot: "/work/release",
    path: "/work/release",
    expected: { cwd: "/work/release", path: "." },
  },
  {
    workspaceRoot: "/work/release",
    path: "~/projects/handoff/",
    expected: { cwd: "~/projects/handoff" },
  },
  {
    workspaceRoot: "/work/release",
    path: "/tmp/reports/",
    expected: { cwd: "/tmp/reports" },
  },
  {
    workspaceRoot: "/work/release",
    path: "/",
    expected: { cwd: "/" },
  },
  {
    workspaceRoot: "/work/release",
    path: "~/",
    expected: { cwd: "~" },
  },
  {
    workspaceRoot: "~/projects/handoff",
    path: "~/projects/handoff/sub/",
    expected: { cwd: "~/projects/handoff", path: "sub" },
  },
])("explorerLocation routes $path from $workspaceRoot", ({ workspaceRoot, path, expected }) => {
  expect(explorerLocation(workspaceRoot, path)).toEqual(expected);
});
