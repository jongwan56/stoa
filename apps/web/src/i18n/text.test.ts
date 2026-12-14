// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveLanguage } from "@stoa/agent-core/i18n/language";
import agentEn from "@stoa/agent-core/i18n/resources/en.json";
import { type Catalog, createText } from "@stoa/agent-core/i18n/text";
import { expect, test } from "vitest";
import { demoCatalogs } from "../demo/demo-text";
import { catalogs, hasText, language, localizedText, text } from "./text";

const root = path.resolve(import.meta.dirname, "../../../..");
const resources = path.join(import.meta.dirname, "resources");

function keys(catalog: Catalog, prefix = ""): string[] {
  return Object.entries(catalog).flatMap(([name, value]) =>
    typeof value === "string" ? [prefix + name] : keys(value, `${prefix}${name}.`),
  );
}

/** Plural forms (`_one`, `_other`) are one sentence; languages need different ones. */
const sentence = (key: string) => key.replace(/_(?:zero|one|two|few|many|other)$/, "");

test("the tests read Korean, as a Korean browser does", () => {
  expect(language).toBe("ko");
});

test("a language comes from the device's choice, then the browser's preference, else English", () => {
  expect(resolveLanguage(["fr-FR", "ko-KR"])).toBe("ko");
  expect(resolveLanguage(["en-GB", "ko"])).toBe("en");
  expect(resolveLanguage(["fr", "de"])).toBe("en");
  expect(resolveLanguage([])).toBe("en");
  localStorage.setItem("stoa.language", "en");
  expect(resolveLanguage(["ko"])).toBe("en");
  localStorage.removeItem("stoa.language");
});

test("every area has the same sentences in English and Korean", () => {
  const files = (language: string) => readdirSync(path.join(resources, language)).sort();
  expect(files("ko")).toEqual(files("en"));
  for (const file of files("en")) {
    const read = (language: string) =>
      JSON.parse(readFileSync(path.join(resources, language, file), "utf8")) as Catalog;
    const en = new Set(keys(read("en")).map(sentence));
    const ko = new Set(keys(read("ko")).map(sentence));
    expect(
      [...en].filter((key) => !ko.has(key)),
      `${file}: missing in Korean`,
    ).toEqual([]);
    expect(
      [...ko].filter((key) => !en.has(key)),
      `${file}: missing in English`,
    ).toEqual([]);
  }
});

test("the Web reads every catalog file in every language, and only the demo reads its own", () => {
  const areas = (directory: string, language: string) =>
    readdirSync(path.join(root, directory, language)).map((file) => file.replace(/\.json$/, ""));
  for (const language of ["en", "ko"] as const) {
    const expected = [
      ...areas("crates/text/resources", language),
      ...areas("apps/web/src/i18n/resources", language),
    ].sort();
    const read = Object.keys(catalogs[language]).filter((area) => !Object.hasOwn(agentEn, area));
    expect([...read, ...Object.keys(demoCatalogs[language])].sort()).toEqual(expected);
    expect(read).not.toContain("demo");
  }
});

test("no area takes a name the Agent Pane's or the Server's and Host's words use", () => {
  const names = (directory: string) =>
    readdirSync(directory).map((file) => file.replace(/\.json$/, ""));
  const host = names(path.join(root, "crates/text/resources/en"));
  const areas = names(path.join(resources, "en"));
  expect(areas.filter((area) => Object.hasOwn(agentEn, area) || host.includes(area))).toEqual([]);
  expect(host.filter((area) => Object.hasOwn(agentEn, area))).toEqual([]);
});

// Code that holds Korean for a reason other than showing it: matching a language, or naming one.
const koreanByDesign: Record<string, string> = {
  // Older Agent Hosts answer in Korean; these recognize those answers.
  "apps/web/src/agent-message-receipt.ts": "Agent Host를 업데이트하는 중입니다",
  "apps/web/src/agent-pane-connection.ts": "요청을 지원하지 않습니다",
  // Korean's own name in the language menu.
  "apps/web/src/components/settings-page.tsx": "한국어",
  // Search and Markdown read Korean text.
  "apps/web/src/search/text-search.ts": "가-힣",
  "packages/agent-core/src/markdown-parser.ts": "원|명|개",
};

test("every sentence the code names exists in English, and none is written in the code", () => {
  const english = createText([{ locale: "en", catalog: { ...catalogs.en, ...demoCatalogs.en } }]);
  const missing: string[] = [];
  const written: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "generated") visit(file);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        const source = readFileSync(file, "utf8");
        const relative = path.relative(root, file);
        // Fixtures are sample content for the Web's design pages, not the interface's words.
        if (!/fixture/.test(entry.name))
          for (const [index, line] of source.split("\n").entries()) {
            if (!/[\uac00-\ud7a3]/.test(line) || /^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line)) continue;
            const allowed = koreanByDesign[relative];
            if (!allowed || !line.includes(allowed)) written.push(`${relative}:${index + 1}`);
          }
        // The names this file gives the i18n `text` (or the demo's), as in
        // `import { text as localized }`.
        const names = [
          ...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]*(?:i18n\/|demo-)text"/g),
        ].flatMap((match) =>
          (match[1] as string)
            .split(",")
            .map((part) => part.trim().match(/^text(?:\s+as\s+(\w+))?$/))
            .filter((part) => part !== null)
            .map((part) => part[1] ?? "text"),
        );
        const call = names.length
          ? new RegExp(`(?<![.\\w])(?:${names.join("|")})\\(\\s*"([A-Za-z0-9_.]+)"`, "g")
          : null;
        for (const match of call ? source.matchAll(call) : []) {
          const key = match[1] as string;
          if (!english.hasText(key) && !english.hasText(`${key}_other`)) {
            missing.push(`${relative}: ${key}`);
          }
        }
      }
    }
  };
  visit(path.join(root, "apps/web/src"));
  visit(path.join(root, "packages/agent-core/src"));
  expect(missing).toEqual([]);
  expect(written).toEqual([]);
  expect(hasText("nowhere.to.be.found")).toBe(false);
});

test("a sentence the Server sent reads as written unless its values can fill it", () => {
  const key = "daemon.jobs.upgradeWaitsForShellWork";
  const sent = (params: Record<string, string>) => ({ key, params, text: "as sent" });
  expect(localizedText(sent({ count: "2" }))).toBe(text(key, { count: 2 }));
  // Said by count, it has only plural forms.
  expect(localizedText(sent({}))).toBe("as sent");
  expect(localizedText(sent({ count: "two" }))).toBe("as sent");
  const slotted = "daemon.agent.unsupportedRequest";
  expect(localizedText({ key: slotted, params: { method: "review" }, text: "as sent" })).toBe(
    text(slotted, { method: "review" }),
  );
  expect(localizedText({ key: slotted, text: "as sent" })).toBe("as sent");
  expect(localizedText({ key: "nowhere.to.be.found", text: "as sent" })).toBe("as sent");
});
