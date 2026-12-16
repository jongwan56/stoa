// @vitest-environment jsdom
import { render, root } from "@stoa/view";
import { expect, test } from "vitest";
import { hasProviderIcon, providerIcon } from "./provider-icon";
import { PaneKindIcon, TabPaneIcons } from "./workspace-tree";

/** The markup the view `PaneKindIcon` draws. */
function paneIcon(props: Parameters<typeof PaneKindIcon>[0]) {
  return root((dispose) => {
    const holder = document.createElement("div");
    holder.append(render(PaneKindIcon(props)));
    dispose();
    return holder.innerHTML;
  });
}

test.each([
  ["copilot", "bot-message-square"],
  ["cursor", "mouse-pointer-2"],
  ["kiro", "scan"],
])("%s has a monochrome Pane glyph", (provider, glyph) => {
  expect(hasProviderIcon(provider)).toBe(true);
  const markup = paneIcon({ kind: "agent", provider });
  expect(markup).toContain(`data-provider-icon="${provider}"`);
  expect(markup).toContain(`lucide-${glyph}`);
  expect(markup).toContain('stroke="currentColor"');
});

test.each([
  ["codex", "image"],
  ["claude", "image"],
  ["antigravity", "image"],
  ["agy", "image"],
  ["grok", "path"],
])("%s uses a product logo at the requested size", (provider, element) => {
  expect(hasProviderIcon(provider)).toBe(true);
  const svg = providerIcon({ provider, class: "size-5", size: 20 });
  expect(svg?.getAttribute("data-provider-icon")).toBe(provider);
  expect(svg?.getAttribute("class")).toBe("size-5");
  expect(svg?.getAttribute("width")).toBe("20");
  expect(svg?.getAttribute("height")).toBe("20");
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
  expect(svg?.querySelector(element)).not.toBeNull();
});

test.each(
  Object.entries(
    import.meta.glob<string>("../assets/provider-logos/*-color.svg", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ),
)("%s draws without masks or filters, which WebKit draws unreliably in an image", (_, markup) => {
  expect(markup).not.toMatch(/<(mask|filter)\b/);
});

test.each(["codex", "claude", "antigravity", "agy", "grok"])(
  "%s has a monochrome product mark that inherits the row color",
  (provider) => {
    const svg = providerIcon({ provider, monochrome: true });
    expect(svg?.getAttribute("fill")).toBe("currentColor");
    expect(svg?.querySelector("path")).not.toBeNull();
    expect(svg?.querySelector("image")).toBeNull();
  },
);

test("custom pane sizes apply to the catalog's framed initials", () => {
  const markup = providerIcon({ provider: "poolside", size: 20 })?.outerHTML ?? "";
  expect(markup).toContain('data-provider-icon="poolside"');
  expect(markup).toContain('aria-hidden="true"');
  expect(markup).toContain('width="20" height="20"');
  expect(markup).toContain(">PS</text>");
});

test("Agent Panes display provider marks and work targets display their own kind", () => {
  const common = { provider: "claude" };
  for (const kind of ["agent", "subagent"] as const) {
    expect(paneIcon({ kind, ...common })).toContain('data-provider-icon="claude"');
  }
  for (const [kind, glyph] of [
    ["terminal", "square-terminal"],
    ["file", "file"],
    ["files", "folder-open"],
    ["fork", "split"],
  ] as const) {
    const markup = paneIcon({ kind, ...common });
    expect(markup).toContain(`lucide-${glyph}`);
    expect(markup).not.toContain("data-provider-icon");
  }
  expect(paneIcon({ kind: "agent", provider: "my-agent" })).toContain("lucide-bot");
  expect(providerIcon({ provider: "my-agent" })).toBeNull();
});

test("a Tab keeps an ACP provider's mark", () => {
  const container = document.createElement("div");
  root((dispose) => {
    container.append(
      render(
        TabPaneIcons({
          item: {
            tab: {
              id: "t",
              workspaceId: "w",
              name: "Tab",
              revision: 0,
              layout: { type: "leaf", paneId: "p" },
              panes: { p: { id: "p", content: { type: "rootAgent", provider: "grok" } } },
            },
            panes: [
              {
                pane: { id: "p", content: { type: "rootAgent", provider: "grok" } },
                kind: "agent",
                position: 1,
                agent: null,
                command: null,
              },
            ],
          } as Parameters<typeof TabPaneIcons>[0]["item"],
        }),
      ),
    );
    dispose();
  });
  expect(container.innerHTML).toContain('data-provider-icon="grok"');
});
