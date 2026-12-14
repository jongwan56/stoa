import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "vitest";
import { parseMarkdown } from "../../../packages/agent-core/src/markdown-parser";
import { root } from "../../../tooling/agent/root";

const parser = path.join(root, "packages/agent-core/src/markdown-parser.ts");
const renderer = path.join(root, "apps/web/src/agent/markdown/document.tsx");
const read = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const review =
  "Agent Pane Markdown boundary changed: review markdown-parser.ts and the renderer in apps/web/src/agent/markdown before accepting this contract.";
const compact = (source: string) => source.replace(/\s+/g, "").replace(/"/g, "'");
function section(source: string, pattern: RegExp): string {
  const match = source.match(pattern);
  expect(match, review).not.toBeNull();
  return compact(match?.[1] ?? "");
}

test("the Agent Pane's renderer parses with Stoa's parser", () => {
  const source = read(renderer);
  const imports = source.match(
    /import\s*\{([^}]*\bstreamingMarkdown\b[^}]*)\}\s*from\s*['"]([^'"]+)['"]/,
  );
  expect(imports, review).not.toBeNull();
  const requireWeb = createRequire(path.join(root, "apps/web/package.json"));
  // The Agent core's export map names its TypeScript sources in `src`.
  expect(requireWeb.resolve(`${imports?.[2] ?? ""}.ts`), review).toBe(parser);
});

test("the renderer uses the reviewed parser options and the parser keeps reviewed defaults", () => {
  expect(section(read(renderer), /const\s+PARSE_OPTIONS\s*=\s*(\{[^}]*\})/), review).toBe(
    "{hardSoftBreaks:true,admonitions:true}",
  );
  const types = (source: string) =>
    parseMarkdown(source).children?.flatMap((node) => [
      node.type,
      ...(node.children?.map((child) => child.type) ?? []),
    ]);
  // Without options a soft line break stays soft and a GitHub alert is an admonition.
  expect(types("a\nb"), review).toEqual(["Paragraph", "Text", "SoftBreak", "Text"]);
  expect(types("> [!NOTE]\n> a"), review).toEqual(["Admonition", "Paragraph"]);
});

// Snapshot only the boundary declarations, not entire implementation files.
// Changed contracts require renderer review; do not blindly refresh the snapshot.
test("the renderer AST and parser options keep their reviewed shape", () => {
  const source = read(parser);
  expect(
    {
      nodes: section(source, /export type NodeType\s*=\s*([^;]+);/),
      node: section(source, /export interface ASTNode\s*\{([^}]+)\}/),
      attributes: section(source, /export interface NodeAttributes\s*\{([^}]+)\}/),
      flags: section(source, /export interface MarkdownParseOptions\s*\{([^}]+)\}/),
    },
    review,
  ).toMatchInlineSnapshot(`
    {
      "attributes": "start?:string;level?:string;url?:string;recognizedLink?:string;title?:string;language?:string;fenceChar?:string;isTask?:string;taskChecked?:string;isInline?:boolean;colCount?:string;headRowCount?:string;bodyRowCount?:string;admonitionType?:string;align?:'left'|'center'|'right'|'default';",
      "flags": "hardSoftBreaks?:boolean;admonitions?:boolean;inlineVisualizations?:boolean;",
      "node": "type:NodeType;content?:string;attributes?:NodeAttributes;children?:ASTNode[];",
      "nodes": "|'Document'|'Paragraph'|'Text'|'Link'|'Heading'|'LineBreak'|'SoftBreak'|'Strong'|'Emphasis'|'Strikethrough'|'Code'|'Image'|'Visualization'|'Blockquote'|'Admonition'|'UnorderedList'|'OrderedList'|'ListItem'|'CodeBlock'|'ThematicBreak'|'Table'|'TableHead'|'TableBody'|'TableRow'|'TableHeaderCell'|'TableCell'",
    }
  `);
});
