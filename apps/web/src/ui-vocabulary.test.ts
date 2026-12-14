import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import ts from "typescript-api";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const sourceDirectories = ["apps/web/src", "packages/agent-core/src"];
const rustDirectories = ["apps/daemon/src", "apps/server/src", "apps/desktop/src-tauri/src"];
const standaloneDirectories = ["apps/web/public", "apps/desktop/start"];
// Every catalog of words people read: the Agent Pane's, the Web's areas and the Server's and
// Host's. The Desktop shell's are Rust literals (`rustDirectories`).
const catalogDirectories = ["apps/web/src/i18n/resources", "crates/text/resources"];
const androidCatalog = (language: string) =>
  `apps/android/android/app/src/main/res/${language === "en" ? "values" : `values-${language}`}/strings.xml`;
const agentCatalog = (language: string) =>
  `packages/agent-core/src/i18n/resources/${language}.json`;
const hangul = /\p{Script=Hangul}/u;
const forbidden =
  /\b(?:Tab|Tabs|Workspace|Pane|Panes|Terminal|Agent)\b|페인|패널으로|좌우로 분할|상하로 분할|E2E 아님/;
// A browser preview embeds JavaScript with fetch() calls in a Rust raw string.
const legacyGitTerms =
  /\b(?:fetch\b(?!\()|(?:pull|push|commits?|branch(?:es)?|remotes?|tags?|upstream|local changes|graphs?)\b)/i;
const cliOutputFiles = new Set([
  // These modules only format and print the job, pane, and agent CLI responses.
  "apps/daemon/src/job_cli_fmt.rs",
  "apps/daemon/src/pane_cli_fmt.rs",
]);
const englishLabel = /^(?:Terminal|Agent|Workspace|Tab|Panes?|Daemons?)$/;
const daemonTerm = /\bDaemons?\b/;
const labelProps = new Set(["aria-label", "label", "placeholder", "tooltip"]);
const allowed = new Map([
  // The receipt treats this exact Daemon response as transient. It is matched on the wire, never shown.
  [
    "apps/web/src/agent-message-receipt.ts",
    new Set(["Agent Host를 업데이트하는 중입니다. 잠시 후 다시 보내주세요."]),
  ],
  // The local Host socket uses this exact marker, which the Daemon localizes on receipt.
  [
    "apps/daemon/src/agent_host/wire.rs",
    new Set([
      "Agent Host에서 이 Pane의 에이전트 세션이 실행되고 있지 않습니다. 다시 연결될 때까지 기다리세요.",
    ]),
  ],
  // The system receives the model's description of the current view in this format.
  [
    "apps/daemon/src/agent/conversation.rs",
    new Set([
      "Workspace 「stoa」 › Tab 「배포」 › Pane 「araso 로그인 버그」 (paneId {}, agent codex, status running)",
    ]),
  ],
  // Captured conversation inputs exercise matching and title generation on user and model text.
  [
    "apps/daemon/src/agent/conversation/tools.rs",
    new Set([
      "Stoa 대화 패널에서 음성으로 Pane을 찾고 메시지를 보내는 흐름을 점검하고, 느린 응답의 원인을 찾아 고치는 작업",
      "배포를 마쳤습니다. server-v0.2.617과 daemon-v0.2.273이 운영에 반영됐고, 이 Mac의 Host도 새 버전으로 다시 연결됐습니다. 남은 확인 항목은 모바일 앱 바의 음성 표시와 Workspace가 없을 때의 진입점입니다. 테스트와 검사는 모두 통과했습니다. 다음으로 확인할 것은 Windows Host의 업그레이드입니다.",
    ]),
  ],
  [
    "apps/daemon/src/agent/identity.rs",
    new Set(["Stoa의 Workspace, Tab, Pane 자동 제목 생성을 복구해줘."]),
  ],
]);
// These English model instructions contain Korean request examples and internal entity names.
const modelInstructions = new Map([
  ["apps/daemon/src/agent/conversation.rs", /^You are Stoa's companion\./],
  [
    "apps/daemon/src/agent/conversation/tools.rs",
    /^What the person's current device shows now \(Workspace, Tab, Pane\)\./,
  ],
  ["apps/daemon/src/agent/identity.rs", /^You name the items of Stoa,/],
]);

function sourceFiles(directory: string, includes: (name: string) => boolean): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return ["fixtures", "generated", "test-support"].includes(entry.name)
        ? []
        : sourceFiles(path, includes);
    }
    return includes(entry.name) ? [path] : [];
  });
}

function isWebSource(name: string): boolean {
  // Named fixture modules are dev-only routes, examples, or test data.
  return (
    /\.[cm]?[jt]sx?$/.test(name) && !/\.test\.|\.generated\.|(?:^|-)fixtures?(?:-|\.)/.test(name)
  );
}

function isJsxLabel(node: ts.Node): boolean {
  if (ts.isJsxText(node)) return true;
  if (!ts.isStringLiteralLike(node)) return false;
  for (let value: ts.Node = node; value.parent; value = value.parent) {
    const parent = value.parent;
    if (ts.isJsxAttribute(parent)) return labelProps.has(parent.name.getText());
    if (ts.isJsxExpression(parent)) {
      return ts.isJsxAttribute(parent.parent) ? labelProps.has(parent.parent.name.getText()) : true;
    }
    if (ts.isConditionalExpression(parent) && value !== parent.condition) continue;
    if (ts.isParenthesizedExpression(parent) || ts.isArrowFunction(parent)) continue;
    // A literal used as a function argument or condition need not become visible text.
    return false;
  }
  return false;
}

function scriptViolations(file: string, source: string, standalone = false, offset = 0): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];

  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const value = node.text.trim();
      if (
        ((hangul.test(value) && (forbidden.test(value) || daemonTerm.test(value))) ||
          (englishLabel.test(value) && isJsxLabel(node)) ||
          (standalone && daemonTerm.test(value))) &&
        !allowed.get(file)?.has(value)
      ) {
        const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
        problems.push(`${file}:${line + offset + 1} ${JSON.stringify(value)}`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(parsed);
  return problems;
}

/** The Android shell's strings by name. */
function androidStrings(file: string): Record<string, string> {
  const source = readFileSync(join(root, file), "utf8");
  return Object.fromEntries(
    Array.from(
      source.matchAll(/<string name="([^"]+)"[^>]*>([^<]*)<\/string>/g),
      ([, name, value]) => [name, value],
    ),
  );
}

/** A catalog's sentences that break the glossary of their language. Literal `stoa` commands and
 * `{{slot}}` names are not prose. */
function catalogViolations(
  file: string,
  language: string,
  catalog: unknown = JSON.parse(readFileSync(join(root, file), "utf8")),
): string[] {
  const problems: string[] = [];
  const visit = (value: unknown, key: string) => {
    if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) visit(item, key ? `${key}.${name}` : name);
      return;
    }
    if (typeof value !== "string") return;
    const prose = value.replace(/`stoa[ \t]+[^`\r\n]+`/g, "").replace(/\{\{\w+\}\}/g, "");
    const broken =
      language === "ko"
        ? forbidden.test(prose) ||
          daemonTerm.test(prose) ||
          /\bmaintenance\b/i.test(prose) ||
          legacyGitTerms.test(prose)
        : daemonTerm.test(prose);
    if (broken) problems.push(`${file} ${key} ${JSON.stringify(value)}`);
  };
  visit(catalog, "");
  return problems;
}

function rustViolations(path: string): string[] {
  const file = relative(root, path);
  const source = readFileSync(path, "utf8");
  // Consume comments and character literals before considering double quotes. Raw strings end
  // at a quote followed by the same number of hashes as the opening delimiter.
  const tokens =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\(?:u\{[\da-f_]+\}|x[\da-f]{2}|[^\n])|[^'\\\n])'|\b(?:br|cr|r)(?<hashes>#{0,255})"(?<raw>[\s\S]*?)"\k<hashes>|"(?<quoted>(?:\\[\s\S]|[^"\\])*)"/giu;
  const problems: string[] = [];
  for (const token of source.matchAll(tokens)) {
    const value = token.groups?.raw ?? token.groups?.quoted;
    if (!value || !hangul.test(value)) continue;
    const prose = value.replace(/`stoa[ \t]+[^`\r\n]+`/g, "");
    const legacyHostTerms =
      /\bmaintenance\b/i.test(prose) || (!cliOutputFiles.has(file) && /\bDaemon\b/.test(prose));
    const legacyGlossaryTerms =
      (forbidden.test(value) || legacyGitTerms.test(value)) &&
      !allowed.get(file)?.has(value) &&
      !modelInstructions.get(file)?.test(value);
    if (legacyHostTerms || legacyGlossaryTerms) {
      const line = source.slice(0, token.index).split("\n").length;
      problems.push(`${file}:${line} ${JSON.stringify(value)}`);
    }
  }
  return problems;
}

/** Standalone pages also contain labels and inline scripts outside the JSX tree. */
function htmlViolations(file: string, source: string): string[] {
  const problems: string[] = [];
  function check(value: string, line?: number) {
    const copy = value.trim();
    if (
      daemonTerm.test(copy) ||
      englishLabel.test(copy) ||
      (hangul.test(copy) && forbidden.test(copy))
    ) {
      problems.push(`${file}:${line ?? 1} ${JSON.stringify(copy)}`);
    }
  }
  function visit(node: DefaultTreeAdapterTypes.Node) {
    if (node.nodeName === "#text" && "value" in node) {
      const parent = node.parentNode?.nodeName;
      if (parent === "script") {
        problems.push(
          ...scriptViolations(
            file,
            node.value,
            true,
            (node.sourceCodeLocation?.startLine ?? 1) - 1,
          ),
        );
      } else if (parent !== "style") {
        check(node.value, node.sourceCodeLocation?.startLine);
      }
      return;
    }
    if ("attrs" in node) {
      for (const { name, value } of node.attrs) {
        if (labelProps.has(name) || name === "title" || name === "alt") {
          check(value, node.sourceCodeLocation?.attrs?.[name]?.startLine);
        }
      }
    }
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(parse(source, { sourceCodeLocationInfo: true }));
  return problems;
}

test("uses the UI glossary of each language", () => {
  const files = sourceDirectories.flatMap((directory) =>
    sourceFiles(join(root, directory), isWebSource),
  );
  const rustFiles = rustDirectories.flatMap((directory) =>
    sourceFiles(join(root, directory), (name) => name.endsWith(".rs")),
  );
  const problems = [
    ...files
      .sort()
      .flatMap((path) => scriptViolations(relative(root, path), readFileSync(path, "utf8"))),
    ...rustFiles.sort().flatMap(rustViolations),
  ];
  for (const language of ["en", "ko"]) {
    const catalogs = catalogDirectories.flatMap((directory) =>
      readdirSync(join(root, directory, language)).map((name) => join(directory, language, name)),
    );
    for (const file of [agentCatalog(language), ...catalogs.sort()])
      problems.push(...catalogViolations(file, language));
    const android = androidCatalog(language);
    problems.push(...catalogViolations(android, language, androidStrings(android)));
  }
  for (const directory of standaloneDirectories) {
    for (const name of readdirSync(join(root, directory)).filter((name) =>
      /\.(html|js)$/.test(name),
    )) {
      const file = join(directory, name);
      const source = readFileSync(join(root, file), "utf8");
      problems.push(
        ...(name.endsWith(".html")
          ? htmlViolations(file, source)
          : scriptViolations(file, source, true)),
      );
    }
  }
  expect(problems, `${problems.length} vocabulary violations\n${problems.join("\n")}`).toEqual([]);
});

// "Stoa" (스토아) ends in a vowel, so it takes 가, 를, 는, 와, 로, 나 and 랑. A Hangul syllable after
// 이 makes it the copula (Stoa이며), which a vowel also takes.
const stoaParticle = /Stoa["'’”」』`]*(?:을|은|과|으로|이나|이랑|이(?!\p{Script=Hangul}))/u;

test("puts the particles of a word ending in a vowel after Stoa", () => {
  const files = new Set([
    ...[
      ...sourceDirectories,
      ...standaloneDirectories,
      ...catalogDirectories,
      ...rustDirectories,
      "apps/desktop/src-tauri/ko.lproj",
    ].flatMap((directory) =>
      sourceFiles(join(root, directory), (name) =>
        /\.(?:[cm]?[jt]sx?|html|json|rs|m|strings)$/.test(name),
      ),
    ),
    join(root, androidCatalog("ko")),
  ]);
  const problems = [...files].sort().flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        stoaParticle.test(line) ? [`${relative(root, path)}:${index + 1} ${line.trim()}`] : [],
      ),
  );
  expect(problems, problems.join("\n")).toEqual([]);
});
