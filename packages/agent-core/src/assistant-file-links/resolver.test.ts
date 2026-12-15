import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DocumentLink,
  type FindPaths,
  findNestedFile,
  linkDestination,
  searchHost,
} from "@stoa/agent-core/path-resolution";
import MarkdownIt from "markdown-it";
import { describe, expect, test, vi } from "vitest";

const workspaceRoot = "/workspace";
const chat = { workspaceRoot };
const doc = { ...chat, documentFolder: "/workspace/docs" };
const file = (raw: string, path: string, lineStart?: number, lineEnd?: number) => ({
  raw,
  path,
  lineStart,
  lineEnd,
});
const opens = (raw: string, path: string, first?: number, last?: number) => ({
  kind: "file",
  target: file(raw, path, first, last),
});

describe("destination selection", () => {
  test.each(["text", "inline-code", "markdown"] as const)(
    "opens parent paths in %s from chat",
    (origin) => {
      expect(linkDestination({ address: "../review/board.png", origin }, chat)).toEqual(
        opens("../review/board.png", "/review/board.png"),
      );
    },
  );

  test.each([
    ["guide/detail.md", "/workspace/docs/guide/detail.md", undefined],
    ["../README.md", "/workspace/README.md", undefined],
    ["guide/spaced%20title.md", "/workspace/docs/guide/spaced title.md", undefined],
    ["guide/detail.md#L3", "/workspace/docs/guide/detail.md", 3],
    ["/external/report.md", "/external/report.md", undefined],
    ["file:///external/report.md", "/external/report.md", undefined],
  ] as const)("uses the document directory for an authored link %s", (href, path, first) => {
    expect(linkDestination({ address: href }, doc)).toEqual(opens(href, path, first));
  });

  test.each([
    ["C:/repo/docs", "../README.md", "C:/repo/README.md"],
    ["C:/repo/docs", "../../", "C:/"],
    ["~/.agent-cache/docs", "../guide.md", "~/.agent-cache/guide.md"],
  ] as const)("resolves an authored link from %s", (documentFolder, href, path) => {
    expect(linkDestination({ address: href }, { ...chat, documentFolder })).toMatchObject({
      kind: "file",
      target: { path },
    });
  });

  test("inferred paths and links in chat resolve from the workspace, irrespective of document base", () => {
    const token = "src/index.rs";
    expect(linkDestination({ address: token, origin: "text" }, doc)).toMatchObject({
      kind: "file",
      target: { path: "/workspace/src/index.rs" },
    });
    const href = "guide/detail.md";
    expect(linkDestination({ address: href }, chat)).toEqual(
      opens(href, "/workspace/guide/detail.md"),
    );
  });

  test.each([
    "docs/guides",
    "docs/guides/",
    "docs/%EC%9D%B4%EB%A0%A5",
    "assets/LICENSE",
    "images/capture.jpg",
    "capture.png",
    "missing.png",
    "archive/download.custom",
    ".review/pane/capture.png",
    "example.com/guides",
  ])("authored %s is an explicit path and needs no suggestions", (href) => {
    const path = `${workspaceRoot}/${decodeURIComponent(href).replace(/\/$/, "")}`;
    expect(linkDestination({ address: href }, chat)).toEqual(opens(href, path));
  });

  test.each([
    { address: "docs/guides", origin: "inline-code" },
    { address: "origin/main", origin: "inline-code" },
    { address: "docs/guides", origin: "text" },

    { address: "" },
  ] satisfies DocumentLink[])(
    "ignores extensionless inferred paths and empty links: %o",
    (link) => {
      expect(linkDestination(link, chat)).toBeNull();
    },
  );

  test.each([
    { address: "http://dumm.md" },
    { address: "http://google.com", origin: "text" },
    { address: "https://example.com/docs" },
    { address: "mailto:someone@example.com" },
    { address: "slack://open" },
    { address: "vscode://file/workspace/a.ts" },
    { address: "tel:+82-10-0000-0000" },
  ] satisfies DocumentLink[])("keeps web, mail and device addresses external: %o", (link) => {
    expect(linkDestination(link, doc)).toEqual({ kind: "url", url: link.address });
  });

  test.each([
    { address: "javascript:alert(1)" },
    { address: "intent://open" },
    { address: "data:text/html,x" },
    { address: "shell:AppsFolder" },
    ...["smb", "afp", "nfs", "cifs"].map((scheme) => ({ address: `${scheme}://server/share` })),
  ] satisfies DocumentLink[])("leads nowhere for unsafe schemes: %o", (link) => {
    expect(linkDestination(link, doc)).toBeNull();
  });

  test("text that reads as a path keeps its escapes; a written link decodes them", () => {
    const address = "docs/space%20here.md";
    expect(linkDestination({ address, origin: "text" }, chat)).toEqual(
      opens(address, "/workspace/docs/space%20here.md"),
    );
    expect(linkDestination({ address }, chat)).toEqual(
      opens(address, "/workspace/docs/space here.md"),
    );
  });

  test.each([
    ["../reports/board.png", "/reports/board.png", undefined, undefined],
    ["board.png?v=2", "/workspace/board.png", undefined, undefined],
    ["docs/a%3Fb%23c.md?v=2#L3", "/workspace/docs/a?b#c.md", 3, undefined],
    ["src/index.rs#L33", "/workspace/src/index.rs", 33, undefined],
    ["src/index.rs:33-40", "/workspace/src/index.rs", 33, 40],
    ["/tmp/outside.txt", "/tmp/outside.txt", undefined, undefined],
    ["~/notes/plan.md", "~/notes/plan.md", undefined, undefined],
    ["docs/space%20here.md", "/workspace/docs/space here.md", undefined, undefined],
  ] as const)("finds %s synchronously with the original line span", (href, path, first, last) => {
    expect(linkDestination({ address: href }, chat)).toEqual(opens(href, path, first, last));
  });

  test.each([
    ["index.rs:12", "index.rs", 12],
    ["docs/space%20here.md", "docs/space%20here.md", undefined],
  ] as const)("asks for a suffix lookup using the raw inline path %s", (href, lookup, first) => {
    expect(linkDestination({ address: href, origin: "inline-code" }, chat)).toEqual({
      kind: "search",
      suffix: lookup,
      token: href,
      guess: file(href, `/workspace/${lookup}`, first),
    });
  });

  test.each([
    ["C:/repo/report%20file.md", undefined],
    ["C:\\repo\\report%20file.md", undefined],
    ["C:/repo/report%20file.md:12", 12],
    ["C:\\repo\\report%20file.md:12", 12],
  ] as const)("only authored Markdown decodes the Windows token %s", (href, first) => {
    const context = { workspaceRoot: "C:/repo" };
    expect(linkDestination({ address: href, origin: "inline-code" }, context)).toMatchObject({
      kind: "file",
      target: { path: "C:/repo/report%20file.md", lineStart: first },
    });
    expect(linkDestination({ address: href }, context)).toMatchObject({
      kind: "file",
      target: { path: "C:/repo/report file.md", lineStart: first },
    });
  });

  test("a link rendered by Markdown opens the actual Unicode file", async () => {
    const root = await mkdtemp(join(tmpdir(), "stoa-link-fixture-"));
    const name = "이력";
    try {
      await mkdir(join(root, "docs"));
      await writeFile(join(root, "docs", `${name}.md`), "recorded history");
      const tokens = new MarkdownIt().parseInline(`[본문](docs/${name}.md)`, {});
      const href = tokens[0]?.children?.find(({ type }) => type === "link_open")?.attrGet("href");
      expect(href).toBe(`docs/${encodeURIComponent(name)}.md`);
      if (!href) throw new Error("Markdown fixture produced no link");
      const result = linkDestination({ address: href }, { workspaceRoot: root });
      if (result?.kind !== "file")
        throw new Error("Expected the generated link to identify a local file");
      expect(await readFile(result.target.path, "utf8")).toBe("recorded history");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function suggestions(...paths: string[]) {
  return vi.fn<FindPaths>().mockResolvedValue({
    error: null,
    entries: paths.map((path) => ({ kind: "file", path })),
  });
}

describe("Host suffix lookup", () => {
  const token = "entry.rs:12";
  const guess = file(token, "/workspace/entry.rs", 12);
  const lookup = (find: FindPaths) =>
    searchHost({ suffix: "entry.rs", guess, token, workspaceRoot, find });
  test("asks the Host for two matches and keeps the original coordinates", async () => {
    const find = suggestions("native/src/entry.rs");
    expect(await lookup(find)).toEqual({
      ...guess,
      path: "/workspace/native/src/entry.rs",
    });
    expect(find).toHaveBeenCalledExactlyOnceWith({
      query: "entry.rs",
      cwd: workspaceRoot,
      matchMode: "suffix",
      includeFiles: true,
      includeDirectories: false,
      limit: 2,
    });
  });
  test("prefers an exact match and rejects ambiguous suffixes", async () => {
    await expect(lookup(suggestions("a/entry.rs", "entry.rs"))).resolves.toEqual(guess);
    await expect(lookup(suggestions("a/entry.rs", "b/entry.rs"))).rejects.toThrow("여러");
  });
  test.each(["empty", "offline"])("surfaces a typed result when the Host is %s", async (mode) => {
    const find = suggestions();
    if (mode === "offline") find.mockRejectedValueOnce(new Error("Host unavailable"));
    await expect(lookup(find)).rejects.toThrow(
      "워크스페이스에 entry.rs:12과 일치하는 파일이 없습니다",
    );
  });
});

describe("fallback after a workspace-relative path is missing", () => {
  const raw = "schema/types.rs:12-14";
  const target = file(raw, "/workspace/schema/types.rs", 12, 14);

  test.each([
    { match: "nested/schema/types.rs", path: "/workspace/nested/schema/types.rs" },
    { match: "schema/types.rs", path: target.path },
    { match: undefined, path: target.path },
  ])("the suffix lookup applies only a more specific path ($match)", async ({ match, path }) => {
    const find = match ? suggestions(match) : suggestions();
    const result = await findNestedFile({ target, workspaceRoot, find });
    expect(find).toHaveBeenCalledExactlyOnceWith({
      query: "schema/types.rs",
      cwd: workspaceRoot,
      matchMode: "suffix",
      includeFiles: true,
      includeDirectories: false,
      limit: 2,
    });
    expect(result).toEqual({ ...target, path });
  });

  test("an ambiguous nested lookup cannot open a missing guessed path", async () => {
    const find = suggestions("a/schema/types.rs", "b/schema/types.rs");
    await expect(findNestedFile({ target, workspaceRoot, find })).rejects.toThrow("여러");
  });

  test("abandoned suggestion lookup leaves the original destination available", async () => {
    const find = suggestions().mockRejectedValueOnce(new Error("offline"));
    await expect(findNestedFile({ target, workspaceRoot, find })).resolves.toBe(target);
  });

  test.each([
    { root: workspaceRoot, item: { ...target, path: "/workspace/types.rs" } },
    { root: workspaceRoot, item: { ...target, path: "/external/schema/types.rs" } },
    { root: workspaceRoot, item: { ...target, path: "~/schema/types.rs" } },
    { root: "  ", item: target },
    { root: workspaceRoot, item: file("/workspace/schema/types.rs", "/workspace/schema/types.rs") },
    {
      root: workspaceRoot,
      item: file("file:///workspace/schema/types.rs", "/workspace/schema/types.rs"),
    },
    { root: "C:/repo", item: file("C:/repo/schema/types.rs", "C:/repo/schema/types.rs") },
    {
      root: "//server/share",
      item: file("\\\\server\\share\\schema\\types.rs", "//server/share/schema/types.rs"),
    },
    ...["docs/guides", "./docs/guides", "docs/guides/"].map((href) => ({
      root: workspaceRoot,
      item: file(href, "/workspace/docs/guides"),
    })),
  ])("does not look up a definite file or directory: $item.raw", async ({ root, item }) => {
    const find = suggestions("nested/schema/types.rs");
    await expect(findNestedFile({ target: item, workspaceRoot: root, find })).resolves.toBe(item);
    expect(find).not.toHaveBeenCalled();
  });

  test("accepts a Windows Host workspace but normalizes its existing match", async () => {
    const find = suggestions("nested/schema/types.rs");
    const workspaceRoot = "C:\\repo\\";
    const target = file("schema/types.rs", "C:\\repo\\schema\\types.rs");
    const result = await findNestedFile({ target, workspaceRoot, find });
    expect(result.path).toBe("C:/repo/nested/schema/types.rs");
    expect(find).toHaveBeenCalledExactlyOnceWith({
      query: "schema/types.rs",
      cwd: workspaceRoot,
      matchMode: "suffix",
      includeFiles: true,
      includeDirectories: false,
      limit: 2,
    });
  });
});
