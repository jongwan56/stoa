// @vitest-environment jsdom

import {
  type LinkScope,
  linkFile,
  openLink,
  type PaneLinks,
} from "@stoa/agent-core/document-links";
import { paneResources } from "@stoa/agent-core/pane-resources";
import type { DocumentLink, FindPaths, PathMatches } from "@stoa/agent-core/path-resolution";
import type { Toaster } from "@stoa/agent-core/toast";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@stoa/agent-core/external-link", () => ({
  openExternalUrl: vi.fn(async () => undefined),
}));

const workspace = "/fixture";
const token: DocumentLink = { address: "guide.md", origin: "text" };
const relative = "docs/guide.md";
const accepted = `${workspace}/${relative}`;
const success = (): PathMatches => ({
  entries: [{ kind: "file", path: relative }],
  error: null,
});
const empty = (): PathMatches => ({ entries: [], error: null });
function replyLater() {
  let respond: (value: PathMatches) => void = () => undefined;
  const response = new Promise<PathMatches>((resolve) => {
    respond = resolve;
  });
  return { respond, response };
}
/** Lets the lookups a step started finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  paneResources.clear();
});

/** A conversation's links on a Host whose workspace can change. */
function host() {
  const getDirectorySuggestions = vi.fn<FindPaths>(async () => success());
  const opened = vi.fn<NonNullable<LinkScope["openFile"]>>();
  const show = vi.fn<Toaster["show"]>();
  let directory = workspace;
  const links: PaneLinks = {
    scope: () => ({
      client: { getDirectorySuggestions },
      serverId: "fixture-host",
      workspaceRoot: directory,
      openFile: (path) => opened(path),
      toast: { show, copied: vi.fn(), error: vi.fn() },
    }),
  };
  return {
    links,
    getDirectorySuggestions,
    opened,
    show,
    switchTo: (next: string) => {
      directory = next;
    },
  };
}

test.each(["missing on click", "failed prefetch"])(
  "a %s lookup can be retried from the same link",
  async (mode) => {
    const fixture = host();
    if (mode === "missing on click") fixture.getDirectorySuggestions.mockResolvedValueOnce(empty());
    else fixture.getDirectorySuggestions.mockRejectedValueOnce(new Error("Host disconnected"));
    const link = linkFile(fixture.links, token);

    if (mode === "missing on click") {
      await openLink(fixture.links, token);
      expect(fixture.show).toHaveBeenCalledWith(
        "워크스페이스에 guide.md과 일치하는 파일이 없습니다",
        {
          tone: "error",
          testID: "assistant-file-link-not-found-toast",
        },
      );
    } else {
      link.prefetch();
      await settle();
      expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(1);
    }
    await openLink(fixture.links, token);
    expect(fixture.opened).toHaveBeenCalledExactlyOnceWith({
      raw: "guide.md",
      path: accepted,
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(2);
  },
);

test("two copies of the same link share the already pending directory request", async () => {
  const fixture = host();
  const request = replyLater();
  fixture.getDirectorySuggestions.mockReturnValueOnce(request.response);
  const copies = [linkFile(fixture.links, token), linkFile(fixture.links, { ...token })];

  for (const copy of copies) copy.prefetch();
  await settle();
  expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(1);
  request.respond(success());
  await settle();
  expect(copies.map((copy) => copy.target()?.path)).toEqual([accepted, accepted]);
  expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(1);
});

test("opening a prefetched link uses the saved file in one request", async () => {
  const fixture = host();
  const link = linkFile(fixture.links, token);
  link.prefetch();
  await settle();
  expect(link.target()?.path).toBe(accepted);
  await openLink(fixture.links, token);
  expect(fixture.opened).toHaveBeenCalledTimes(1);
  expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(1);
});

test("a late response cannot open the old workspace after the Pane changes directories", async () => {
  const fixture = host();
  const request = replyLater();
  fixture.getDirectorySuggestions.mockReturnValueOnce(request.response);
  const opening = openLink(fixture.links, token);
  await settle();
  expect(fixture.getDirectorySuggestions).toHaveBeenCalledTimes(1);
  fixture.switchTo("/another");
  request.respond(success());
  await opening;
  expect(fixture.opened).not.toHaveBeenCalled();
});
