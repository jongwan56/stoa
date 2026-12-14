import { expect, test } from "vitest";
import { parseMarkdown, streamingMarkdown } from "../../../packages/agent-core/src/markdown-parser";

type Node = ReturnType<typeof parseMarkdown>;
const parse = (source: string) =>
  parseMarkdown(source, { hardSoftBreaks: true, admonitions: true });
const content = (node: Node): string => node.content ?? node.children?.map(content).join("") ?? "";
const nodes = (node: Node, type: Node["type"]): Node[] => [
  ...(node.type === type ? [node] : []),
  ...(node.children?.flatMap((child) => nodes(child, type)) ?? []),
];

test.each([
  ["**강조**하고", "강조"],
  ["**설정(필수)**을", "설정(필수)"],
  ["**“중요한 말”**이라고", "“중요한 말”"],
  ["**중요!**라고", "중요!"],
  ["**100%**를", "100%"],
  ["**C++**로", "C++"],
  ["**`설정`**을", "설정"],
  ["앞에**(강조)**뒤에", "(강조)"],
  ["**범위(100~200)**와", "범위(100~200)"],
  ["**“100~200”**과", "“100~200”"],
  ["**약 10~20%**를", "약 10~20%"],
  ["**テスト。**です", "テスト。"],
  ["**测试。**可以", "测试。"],
])("recognizes CJK emphasis without rewriting %s", (source, bold) => {
  expect(nodes(parse(source), "Strong").map(content)).toEqual([bold]);
});

test.each([
  "100~200 또는 200~300",
  "100 ~ 200 또는 200 ~ 300",
  "100~ 200 또는 200~ 300",
  "100 ~200 또는 200 ~300",
  "10~20명, 30~40명",
  "1~3일 동안 5~10회 진행",
  "2025~2026년과 2027~2028년",
  "-10~-5도, 5~10도",
  "10%~20%, 30%~40%",
  "10명 ~ 20명, 30명 ~ 40명",
  "16:00~18:30, 19:00~21:00",
  "월~금, 오전 9~오후 6시",
  "서울~부산, 부산~대구",
  "좋아~정말~좋아",
])("preserves range text %s", (source) => {
  const tree = parse(source);
  expect(nodes(tree, "Strikethrough")).toEqual([]);
  expect(content(tree)).toBe(source);
});

test("keeps single and double tilde strikes alongside ranges and nesting", () => {
  const tree = parse("~삭제(필수)~를 ~~다시~~ 확인. ~100~ **~취소~** 100~200 / 300 ~ 400");
  expect(nodes(tree, "Strikethrough").map(content)).toEqual(["삭제(필수)", "다시", "100", "취소"]);
  expect(content(tree)).toContain("100~200 / 300 ~ 400");
});

test("does not reinterpret code, escaped delimiters or destinations", () => {
  const source =
    "`**설정(필수)**을 100~200` \\*\\*별표\\*\\* \\~물결\\~\n\n```md\n**설정(필수)**을 100~200\n```\n\n[문서](https://example.com/100~200)";
  const tree = parse(source);
  expect(nodes(tree, "Strong")).toEqual([]);
  expect(nodes(tree, "Strikethrough")).toEqual([]);
  expect(nodes(tree, "Code").map(content)).toEqual(["**설정(필수)**을 100~200"]);
  expect(nodes(tree, "CodeBlock").map(content)).toEqual(["**설정(필수)**을 100~200\n"]);
  expect(nodes(tree, "Link")[0]?.attributes?.url).toBe("https://example.com/100~200");
});

test("adapts tables, task lists, reference images, code fences and admonitions", () => {
  const tree = parse(
    '3. first\n4. second\n\n- [x] done\n  - nested\n\n| A | B |\n| :- | -: |\n| **굵게** | 100~200 |\n\n![image][ref]\n\n[ref]: /image.png "title"\n\n~~~mermaid\nflowchart LR\n A-->B\n~~~\n\n> [!NOTE]\n> **설정(필수)**을\n\nline one\nline two',
  );
  expect(nodes(tree, "OrderedList")[0]?.attributes?.start).toBe("3");
  expect(nodes(tree, "ListItem").some((node) => node.attributes?.taskChecked === "true")).toBe(
    true,
  );
  expect(nodes(tree, "TableHeaderCell").map((node) => node.attributes?.align)).toEqual([
    "left",
    "right",
  ]);
  expect(nodes(tree, "TableCell").map(content)).toEqual(["굵게", "100~200"]);
  expect(nodes(tree, "Image")[0]).toMatchObject({
    attributes: { url: "/image.png", title: "title" },
  });
  expect(nodes(tree, "CodeBlock")[0]).toMatchObject({
    attributes: { language: "mermaid", fenceChar: "~" },
  });
  expect(nodes(tree, "Admonition")[0]).toMatchObject({ attributes: { admonitionType: "note" } });
  expect(nodes(tree, "LineBreak")).toHaveLength(1);
});

test("accepts incomplete streaming prefixes and displays the completed emphasis", () => {
  const source = "**설정(필수)**을 확인하세요. 100~200 또는 200~300";
  for (let i = 0; i <= source.length; i++) expect(() => parse(source.slice(0, i))).not.toThrow();
  expect(nodes(parse(source), "Strong").map(content)).toEqual(["설정(필수)"]);
  expect(nodes(parse(source), "Strikethrough")).toEqual([]);
});

test("keeps escaped task and alert markers literal", () => {
  const tree = parse(
    "- \\[x] literal\n- [x] **done**\n- [ ]\n\n> \\[!NOTE]\n> literal\n\n> [!TIP]\n> note",
  );
  expect(nodes(tree, "ListItem").map((node) => node.attributes?.taskChecked)).toEqual([
    undefined,
    "true",
    "false",
  ]);
  expect(nodes(tree, "Admonition").map((node) => node.attributes?.admonitionType)).toEqual(["tip"]);
  expect(nodes(tree, "Blockquote")).toHaveLength(1);
});

test("preserves GFM autolinks while leaving bare filenames to the Host", () => {
  const tree = parse("README.md example.com www.example.com https://example.com user@example.com");
  expect(nodes(tree, "Link").map((node) => node.attributes?.url)).toEqual([
    "http://www.example.com",
    "https://example.com",
    "mailto:user@example.com",
  ]);
  expect(content(tree)).toBe(
    "README.md example.com www.example.com https://example.com user@example.com",
  );
});

test("streaming prefixes and replacements match whole-document parsing", () => {
  const read = streamingMarkdown({ hardSoftBreaks: true, admonitions: true }, (tree) => tree);
  const source = [
    "First **paragraph** with [later][ref].",
    "# Heading",
    "- [x] item\n\n  inside\n- second",
    "Outside paragraph",
    "~~~js\n\n# inside\n\ntext\n~~~",
    "> [!NOTE]\n> note",
    "Name | Value\n--- | ---\nleft | right",
    "Last paragraph",
    "[ref]: /late",
  ].join("\n\n");
  for (const input of [source, source.replaceAll("\n", "\r\n")]) {
    for (let end = 1; end <= input.length; end++) {
      const prefix = input.slice(0, end);
      expect(read(prefix, true)).toEqual(parse(prefix));
    }
    expect(read(input, false)).toEqual(parse(input));
  }
});

test("streaming open code fences match full parsing across every character prefix", () => {
  const read = streamingMarkdown({ hardSoftBreaks: true, admonitions: true }, (tree) => tree);
  const cases = [
    `\`\`\`js\nconst a = \`hello ${"$"}{1}\`;\nconst b = '\`\`\`not-closing';\n\`\`\`\nAfter.`,
    "Intro paragraph.\n\n````ts\n```\nstill inside\n````\n\nTail.",
    "   ```py\n   x = 1\n   ```\n",
    "~~~sh\necho hi\n  ~~~\nDone",
  ];
  for (const input of cases) {
    for (let end = 1; end <= input.length; end++) {
      const prefix = input.slice(0, end);
      expect(read(prefix, true)).toEqual(parse(prefix));
    }
    expect(read(input, false)).toEqual(parse(input));
  }
});
