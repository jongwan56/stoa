// @vitest-environment jsdom
import {
  clearProviderSnapshotIcons,
  replaceProviderSnapshotIcons,
} from "@stoa/agent-core/data/provider-icons";
import { afterEach, expect, test } from "vitest";
import { mountView } from "../test-kit";
import { FileKindIcon } from "./file-kind-icon";
import { HostProviderMark, ProviderMark } from "./provider-icon";
import { SvgMarkup } from "./svg-markup";

afterEach(() => clearProviderSnapshotIcons("host"));

function drawn(markup: string, color?: string) {
  return mountView(() => <SvgMarkup markup={markup} size={16} color={color} />, {}).container;
}

test("an SVG document is drawn at the size asked, its currentColor in the color given", () => {
  const svg = drawn(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="48"><path fill="currentColor" fill-rule="evenodd" d="M0 0h24v24z"/></svg>',
    "#123456",
  ).querySelector("svg");
  expect(svg).toBeInstanceOf(SVGSVGElement);
  expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
  expect([svg?.getAttribute("width"), svg?.getAttribute("height")]).toEqual(["16", "16"]);
  expect(svg?.getAttribute("color")).toBe("#123456");
  expect(svg?.getAttribute("aria-hidden")).toBe("true");
  expect(svg?.querySelector("path")?.getAttribute("fill-rule")).toBe("evenodd");
});

test("a mark keeps its own colors, gradients, styles and lettering", () => {
  const svg = drawn(
    '<svg viewBox="0 0 32 32" xml:space="preserve"><defs><linearGradient id="g"><stop offset="0" stop-color="#6ba4d7"/></linearGradient></defs><rect width="32" height="32" fill="url(#g)" style="opacity: 0.5; stroke-width: 2"/><text x="4" y="20">AI</text></svg>',
  ).querySelector("svg");
  expect(svg?.hasAttribute("color")).toBe(false);
  expect(svg?.querySelector("stop")?.getAttribute("stop-color")).toBe("#6ba4d7");
  const rect = svg?.querySelector("rect");
  expect(rect?.getAttribute("fill")).toBe("url(#g)");
  expect(rect?.getAttribute("style")).toBe("opacity:0.5;stroke-width:2");
  expect(svg?.querySelector("text")?.textContent).toBe("AI");
  // Rebuilt in the SVG namespace even when the markup named none.
  expect(rect?.namespaceURI).toBe("http://www.w3.org/2000/svg");
});

test("nothing that runs code or reaches out of the document is drawn", () => {
  const svg = drawn(
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)">',
      "<script>alert(2)</script>",
      "<style>path{fill:red}</style>",
      '<foreignObject width="24" height="24"><div>html</div></foreignObject>',
      '<image href="https://example.com/a.png" width="24" height="24"/>',
      '<use href="#local"/>',
      '<use href="https://example.com/b.svg#x"/>',
      '<path d="M0 0" onclick="alert(3)" fill="url(https://example.com/f)"/>',
      '<a href="javascript:alert(4)"><path d="M1 1"/></a>',
      "</svg>",
    ].join(""),
  ).querySelector("svg");
  expect(svg?.hasAttribute("onload")).toBe(false);
  expect(svg?.querySelectorAll("script, style, foreignObject, a")).toHaveLength(0);
  expect(svg?.querySelector("image")?.hasAttribute("href")).toBe(false);
  expect([...(svg?.querySelectorAll("use") ?? [])].map((use) => use.getAttribute("href"))).toEqual([
    "#local",
    null,
  ]);
  const path = svg?.querySelector("path");
  expect(path?.hasAttribute("onclick")).toBe(false);
  expect(path?.hasAttribute("fill")).toBe(false);
});

test("markup that is not an SVG document draws nothing", () => {
  expect(drawn("<svg><path></svg>").querySelector("svg")).toBeNull();
  expect(drawn('<div xmlns="http://www.w3.org/1999/xhtml"/>').querySelector("svg")).toBeNull();
});

test("each drawing is a copy of its own", () => {
  const markup = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
  const { container } = mountView(
    () => [<SvgMarkup markup={markup} size={12} />, <SvgMarkup markup={markup} size={20} />],
    {},
  );
  const sizes = [...container.querySelectorAll("svg")].map((svg) => svg.getAttribute("width"));
  expect(sizes).toEqual(["12", "20"]);
});

test("a file's glyph and color say what kind of file it is", () => {
  const glyph = (fileName: string) => {
    const svg = mountView(() => <FileKindIcon fileName={fileName} size={16} />, {}).container
      .firstElementChild;
    return [svg?.getAttribute("class")?.split(" ")[1], svg?.getAttribute("stroke")];
  };
  expect(glyph("main.TSX")).toEqual(["lucide-file-code", "var(--link)"]);
  expect(glyph("data.json")).toEqual(["lucide-braces", "var(--status-merged)"]);
  expect(glyph("backup.sqlite")).toEqual(["lucide-database", "var(--status-merged)"]);
  for (const file of ["data.csv", "data.tsv", "data.xlsx"])
    expect(glyph(file)).toEqual(["lucide-file-spreadsheet", "var(--status-merged)"]);
  expect(glyph("photo.heic")).toEqual(["lucide-file-image", "var(--success)"]);
  expect(glyph("README.md")).toEqual(["lucide-file-text", "var(--muted-foreground)"]);
  expect(glyph("Dockerfile")).toEqual(["lucide-settings-2", "currentColor"]);
  expect(glyph(".env.local")).toEqual(["lucide-settings-2", "currentColor"]);
  expect(glyph("LICENSE")).toEqual(["lucide-file", "currentColor"]);
});

const REPORTED =
  '<svg xmlns="http://www.w3.org/2000/svg" data-reported="yes"><path d="M0 0"/></svg>';

test("a provider's mark is the one its Host reported, unless Stoa draws that provider", () => {
  const mark = (provider: string, svg?: string) =>
    mountView(() => <ProviderMark provider={provider} svg={svg} size={16} color="red" />, {})
      .container.firstElementChild;
  expect(mark("some-agent", REPORTED)?.getAttribute("data-reported")).toBe("yes");
  const claude = mark("claude", REPORTED);
  expect(claude?.getAttribute("data-provider-icon")).toBe("claude");
  expect(claude?.getAttribute("color")).toBe("red");
  expect(mark("grok", REPORTED)?.getAttribute("data-provider-icon")).toBe("grok");
  expect(mark("someone-new")?.getAttribute("class")).toContain("lucide-bot");
});

test("a provider's mark on a Host follows what the Host reports", () => {
  const { container } = mountView(
    () => <HostProviderMark provider="some-agent" serverId="host" size={16} color="red" />,
    {},
  );
  expect(container.querySelector("svg")?.getAttribute("class")).toContain("lucide-bot");
  replaceProviderSnapshotIcons("host", [{ provider: "some-agent", iconSvg: REPORTED }]);
  expect(container.querySelector("svg")?.getAttribute("data-reported")).toBe("yes");
});
