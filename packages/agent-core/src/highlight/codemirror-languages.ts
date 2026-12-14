import { javascript } from "@codemirror/lang-javascript";
import {
  type Language,
  LanguageDescription,
  LanguageSupport,
  LRLanguage,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";

const js = javascript().language;
const jsx = javascript({ jsx: true }).language;
const ts = javascript({ typescript: true }).language;
const tsx = javascript({ typescript: true, jsx: true }).language;

const immediate = new Map<string, Language>(
  Object.entries({
    js,
    mjs: js,
    cjs: js,
    jsx,
    ts,
    mts: ts,
    cts: ts,
    tsx,
  }),
);

const extra = [
  LanguageDescription.of({
    name: "Svelte",
    extensions: ["svelte"],
    load: async () => (await import("@replit/codemirror-lang-svelte")).svelte(),
  }),
  LanguageDescription.of({
    name: "Nix",
    extensions: ["nix"],
    load: async () => (await import("@replit/codemirror-lang-nix")).nix(),
  }),
  LanguageDescription.of({
    name: "Terraform",
    alias: ["hcl"],
    extensions: ["tf", "tfvars", "hcl"],
    load: async () => (await import("codemirror-lang-hcl")).hcl(),
  }),
  LanguageDescription.of({
    name: "Elixir",
    extensions: ["ex", "exs"],
    load: async () =>
      new LanguageSupport(LRLanguage.define({ parser: (await import("lezer-elixir")).parser })),
  }),
  LanguageDescription.of({
    name: "Astro",
    extensions: ["astro"],
    load: async () => (await import("./astro-language.js")).astro(),
  }),
];
const catalog = [...extra, ...languages];

function basename(filename: string) {
  return filename.replaceAll("\\", "/").split("/").at(-1) ?? "";
}

function suffix(filename: string) {
  const name = basename(filename).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot < 0 ? name : name.slice(dot + 1);
}

function description(filename: string) {
  const name = basename(filename);
  const extension = suffix(name);
  return (
    LanguageDescription.matchFilename(catalog, name) ??
    LanguageDescription.matchLanguageName(catalog, extension, false)
  );
}

export function getCodeMirrorLanguage(filename: string): Language | null {
  return immediate.get(suffix(filename)) ?? description(filename)?.support?.language ?? null;
}

export async function loadCodeMirrorLanguage(filename: string): Promise<Language | null> {
  const ready = getCodeMirrorLanguage(filename);
  if (ready) return ready;
  const match = description(filename);
  if (!match) return null;
  try {
    return (await match.load()).language;
  } catch {
    return null;
  }
}

export function isCodeMirrorLanguageSupported(filename: string) {
  return Boolean(immediate.get(suffix(filename)) || description(filename));
}
