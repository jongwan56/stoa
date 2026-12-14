import {
  classifyAssistantFileLink,
  normalizeInlinePathTarget,
  parseAssistantFileLink,
  parseFileProtocolUrl,
  parseInlinePathToken,
} from "@stoa/agent-core/path-links";
import { describe, expect, test } from "vitest";

const workspaceRoot = "/workspace";
const posix = "/workspace/src/index.rs";
const windows = "C:/repo/src/index.rs";
const relative = "src/index.rs";
const address = (raw: string, path: string, lineStart?: number, lineEnd?: number) => ({
  raw,
  path,
  lineStart,
  lineEnd,
});

describe("line coordinates in Host file references", () => {
  test.each([
    [":14", undefined],
    [":14-19", 19],
    [":14:7", undefined],
    [":14:7-19:3", 19],
    ["(14,7)", undefined],
    ["(14,7-19,3)", 19],
    [" lines 14-19", 19],
    ["\n  LiNe\t14-19", 19],
  ] as const)("an inline suffix %s supplies line coordinates", (suffix, end) => {
    const token = relative + suffix;
    expect(parseInlinePathToken(token)).toEqual(address(token, relative, 14, end));
  });

  test.each(["README.md", relative, ":14", ":14-19", `${relative}:0:7`, `${relative}(19,7-14,3)`])(
    "ignores the inline token without a valid file line range %s",
    (input) => {
      expect(parseInlinePathToken(input)).toBeNull();
    },
  );

  test.each([
    ["file:///data/report.md", "/data/report.md", undefined, undefined],
    ["file:///data/report.md#L24", "/data/report.md", 24, undefined],
    ["file:///data/report.md#L24C2-L28C3", "/data/report.md", 24, 28],
    ["file:///data/report.md#l24c2-28c3", "/data/report.md", 24, 28],
    ["file:///data/report.md#heading", "/data/report.md", undefined, undefined],
    ["file:///C:/repo/src/index.rs#L24-L28", windows, 24, 28],
  ] as const)("decodes %s as a filesystem URL", (url, file, first, last) => {
    expect(parseFileProtocolUrl(url)).toEqual(address(url, file, first, last));
  });

  test.each(["https://example.com/test.ts#L10", "file:///data/report.md#L28-L24"])(
    "rejects the invalid file protocol reference %s",
    (token) => {
      expect(parseFileProtocolUrl(token)).toBeNull();
    },
  );
});

describe("selecting the link type", () => {
  test.each(["https://dumm.md", "mailto:help@example.com"])(
    "routes the explicit URL %s outside the filesystem",
    (raw) => {
      expect(classifyAssistantFileLink(raw, { workspaceRoot })).toEqual({ kind: "external", raw });
      expect(parseAssistantFileLink(raw, { workspaceRoot })).toBeNull();
    },
  );

  test.each(["changes.md", "pane.tsx"])("a basename can be looked up by the Host: %s", (raw) => {
    expect(classifyAssistantFileLink(raw, { workspaceRoot })).toEqual({
      kind: "ambiguousFileCandidate",
      target: address(raw, `${workspaceRoot}/${raw}`),
    });
  });

  test("a path with a directory and line range needs no basename lookup", () => {
    const raw = `${relative}#L4`;
    expect(classifyAssistantFileLink(raw, { workspaceRoot })).toEqual({
      kind: "directFile",
      target: address(raw, posix, 4),
    });
  });

  test.each([
    "example.com",
    "example.com:80",
    "openai.com/docs",
    "google.com",
    "main",
    "origin/main",
    "d993f91",
    "1234567",
    "review main d993f91",
    "cargo test -- apps/web/src/start.ts apps/web/src/config.ts",
    "/tmp/My Report.md",
    "docs/my report.md",
    "cat /tmp/report.md",
  ])("plain content is not a filesystem destination: %s", (token) => {
    expect(classifyAssistantFileLink(token, { workspaceRoot })).toBeNull();
  });
});

describe("resolving links against the filesystem", () => {
  test.each([
    ["README.md", "/workspace/README.md", undefined, undefined],
    ["main.ts:5", "/workspace/main.ts", 5, undefined],
    ["src/index.rs#L33", posix, 33, undefined],
    [`${posix}#L33`, posix, 33, undefined],
    [`${posix}:33`, posix, 33, undefined],
    [`${windows}#L12-L20`, windows, 12, 20],
    [`${windows}:12-20`, windows, 12, 20],
    ["/tmp/external.rs", "/tmp/external.rs", undefined, undefined],
    ["file:///tmp/external.rs", "/tmp/external.rs", undefined, undefined],
    ["~/notes/plan.md", "~/notes/plan.md", undefined, undefined],
    ["~/notes/plan.md:19", "~/notes/plan.md", 19, undefined],
    ["~\\notes\\plan.md", "~/notes/plan.md", undefined, undefined],
    ["/tmp/한글.md", "/tmp/한글.md", undefined, undefined],
    ["/tmp/한글.md#L3", "/tmp/한글.md", 3, undefined],
    ["docs/my%20file.md", "/workspace/docs/my%20file.md", undefined, undefined],
    ["/tmp/my%20file.md:3", "/tmp/my%20file.md", 3, undefined],
  ] as const)("locates the file named by %s", (token, file, first, last) => {
    const root = token.startsWith("C:") ? "C:/repo" : workspaceRoot;
    expect(parseAssistantFileLink(token, { workspaceRoot: root })).toEqual(
      address(token, file, first, last),
    );
  });

  test.each(["https://example.com/workspace/src/index.rs", `${posix}#L20-L12`])(
    "ignores a non-local or malformed destination %s",
    (raw) => {
      expect(parseAssistantFileLink(raw, { workspaceRoot })).toBeNull();
    },
  );

  test.each([
    "/tmp/100% packet loss",
    "/workspace/0% off",
    "/var/log/%PATH%/build.log",
    "file:///tmp/100% packet loss",
  ])("literal percentage text cannot break link rendering: %s", (raw) => {
    expect(() => parseAssistantFileLink(raw, { workspaceRoot })).not.toThrow();
    if (raw.startsWith("file:")) expect(() => parseFileProtocolUrl(raw)).not.toThrow();
  });

  const korean = encodeURIComponent("이력");
  test.each([
    [`docs/reports/${korean}.md`, "/workspace/docs/reports/이력.md", undefined],
    ["docs/my%20file.md#L5", "/workspace/docs/my file.md", 5],
    [`/tmp/${korean}.md:3`, "/tmp/이력.md", 3],
    [`~/notes/${korean}.md`, "~/notes/이력.md", undefined],
    ["C:/repo/my%20dir/index.rs#L8", "C:/repo/my dir/index.rs", 8],
    ["docs/report.md%3A12", "/workspace/docs/report.md:12", undefined],
    ["docs/report.md%2812%2C4%29", "/workspace/docs/report.md(12,4)", undefined],
  ] as const)("decodes a literal filename segment in Markdown %s", (raw, file, first) => {
    expect(parseAssistantFileLink(raw, { workspaceRoot, decodeHref: true })).toEqual(
      address(raw, file, first),
    );
  });

  test.each([
    ["/tmp/My Report.md", "/tmp/My Report.md", undefined, undefined],
    ["docs/한글 보고서.md", "/workspace/docs/한글 보고서.md", undefined, undefined],
    ["C:/Users/Test User/report.md", "C:/Users/Test User/report.md", undefined, undefined],
    ["file:///tmp/My Report.md", "/tmp/My Report.md", undefined, undefined],
    ["~/My Notes/report.md", "~/My Notes/report.md", undefined, undefined],
    ["/tmp/My%20Report.md", "/tmp/My Report.md", undefined, undefined],
    ["/tmp/My%2520 Report.md", "/tmp/My%20 Report.md", undefined, undefined],
    ["/tmp/My Report.md#L5-L8", "/tmp/My Report.md", 5, 8],
  ] as const)("an authored link may contain whitespace: %s", (raw, file, first, last) => {
    const result = classifyAssistantFileLink(raw, {
      workspaceRoot,
      explicitLink: true,
      decodeHref: true,
    });
    expect(result).toEqual({ kind: "directFile", target: address(raw, file, first, last) });
  });
});

test.each([
  [relative, "src", relative],
  [posix, "src", relative],
  ["/tmp/external.rs", "/tmp", "/tmp/external.rs"],
  ["~/notes/plan.md", "~/notes", "~/notes/plan.md"],
  [workspaceRoot, ".", undefined],
  ["/workspace/src/", "src", undefined],
] as const)("maps %s to the parent directory and optional file", (path, directory, file) => {
  const target = normalizeInlinePathTarget(path, workspaceRoot);
  expect(target).toEqual({ directory, ...(file ? { file } : {}) });
});
