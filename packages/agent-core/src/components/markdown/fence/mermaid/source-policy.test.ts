import { containsUnsafeMermaidSource } from "@stoa/agent-core/diagram-input";
import { expect, test } from "vitest";

const graph = (lines: string) => `flowchart LR\n${lines}`;
const image = "https://assets.example.invalid/chart.png";

test.each([
  `A@{ img: "${image}" }`,
  "A@{ icon: 'sample:marker' }",
  "A@{ shape: rect }",
  'A["<img src=chart.png>"]',
  'A["<i class=note>styled</i>"]',
  'A["&#60;img src=chart.png&#62;"]',
  'A["</b>"]',
  `A["url(${image})"]`,
  'A["@import baseline"]',
])("diagram preview refuses nonlocal markup and shape data (%s)", (fragment) => {
  expect(containsUnsafeMermaidSource(graph(fragment))).toBe(true);
});

test.each(["img", '"img"', "'img'", '"\\u0069mg"', '"\\u{69}mg"', '"\\x69mg"', '"\\U00000069mg"'])(
  "shape data is unavailable even when the YAML key is expressed as %s",
  (key) => {
    expect(containsUnsafeMermaidSource(graph(`A@{ ${key}: "${image}" }`))).toBe(true);
  },
);

test("renderer configuration and YAML mapping forms cannot add resources", () => {
  const options = '%%{init: { "themeCSS": "p { color: blue }" }}%%';
  expect(containsUnsafeMermaidSource(`${options}\n${graph("A --> B")}`)).toBe(true);
  for (const key of ['? img\n : "asset.png"', 'alias: &ref img\n ? *ref\n : "asset.png"']) {
    expect(containsUnsafeMermaidSource(graph(`A@{ ${key} }`))).toBe(true);
  }
});

test.each(["110000", "ABCDEF"])("invalid Unicode escape %s fails closed", (codePoint) => {
  const source = graph(`A["\\u{${codePoint}}"]`);
  expect(containsUnsafeMermaidSource(source)).toBe(true);
});

test.each([
  graph("Open --> Done"),
  graph('A["Read<br>save"]'),
  graph('A["Read<br/>save"]'),
  graph('A["<i>Status</i>"]'),
  "sequenceDiagram\nReader->>Host: 2 < 3 and 3 > 2",
])("plain flow and sequence labels pass the preview filter", (source) => {
  expect(containsUnsafeMermaidSource(source)).toBe(false);
});
