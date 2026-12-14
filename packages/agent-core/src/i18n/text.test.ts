import { describe, expect, it } from "vitest";
import en from "./resources/en.json";
import ko from "./resources/ko.json";
import { createText, hasText, text } from "./text";

describe("the Pane's words", () => {
  it("are Korean, with slots filled", () => {
    expect(text("message.turnFooter.workedFor", { duration: "14s" })).toBe("14s 소요");
  });

  it("keep a slot whose value is missing and empty one whose value is null", () => {
    expect(text("message.turnFooter.workedFor")).toBe("{{duration}} 소요");
    expect(text("message.turnFooter.workedFor", {})).toBe("{{duration}} 소요");
    expect(text("message.turnFooter.workedFor", { duration: null })).toBe(" 소요");
  });

  it("pick Korean's single plural form by count", () => {
    expect(text("agentStream.warnings.count", { count: 1 })).toBe("경고 1개");
    expect(text("agentStream.warnings.count", { count: 3 })).toBe("경고 3개");
  });

  it("read as the key when no language has it", () => {
    expect(text("nowhere.to.be.found")).toBe("nowhere.to.be.found");
    expect(hasText("nowhere.to.be.found")).toBe(false);
  });

  it("know sentences, not groups of them", () => {
    expect(hasText("message.turnFooter.workedFor")).toBe(true);
    expect(hasText("message.turnFooter")).toBe(false);
  });

  it("cover every English sentence in Korean", () => {
    const korean = createText([{ locale: "ko", catalog: ko }]);
    const english = createText([{ locale: "en", catalog: en }]);
    const keys = (catalog: object, prefix = ""): string[] =>
      Object.entries(catalog).flatMap(([name, value]) =>
        typeof value === "string" ? [prefix + name] : keys(value, `${prefix}${name}.`),
      );
    expect(keys(en).filter((key) => !korean.hasText(key))).toEqual([]);
    expect(keys(ko).filter((key) => !english.hasText(key))).toEqual([]);
  });
});

describe("a language without the words", () => {
  const { text: say, hasText: knows } = createText([
    {
      locale: "ko",
      catalog: { greeting: "안녕 {{name}}", files: { count_other: "파일 {{count}}개" } },
    },
    {
      locale: "en",
      catalog: {
        greeting: "Hello {{name}}",
        farewell: "Bye {{name}}",
        files: { count_one: "{{count}} file", count_other: "{{count}} files" },
        rows: { count_one: "{{count}} row", count_other: "{{count}} rows" },
      },
    },
  ]);

  it("falls back to English", () => {
    expect(say("greeting", { name: "Ann" })).toBe("안녕 Ann");
    expect(say("farewell", { name: "Ann" })).toBe("Bye Ann");
    expect(knows("farewell")).toBe(true);
  });

  it("uses each language's own plural rules", () => {
    expect(say("files.count", { count: 1 })).toBe("파일 1개");
    expect(say("rows.count", { count: 1 })).toBe("1 row");
    expect(say("rows.count", { count: 0 })).toBe("0 rows");
    expect(say("rows.count", { count: 2 })).toBe("2 rows");
  });
});

describe("a count another process sent", () => {
  const { said } = createText([
    {
      locale: "en",
      catalog: { rows: { count_one: "{{count}} row", count_other: "{{count}} rows" } },
    },
  ]);

  it("picks a plural form only when it is an integer, as Rust's stoa_text reads it", () => {
    expect(said("rows.count", { count: "+1" })).toBe("+1 row");
    expect(said("rows.count", { count: "-3" })).toBe("-3 rows");
    expect(said("rows.count", { count: "9223372036854775807" })).toBe("9223372036854775807 rows");
    for (const count of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      "1".repeat(400),
      "9223372036854775808",
      " 1",
      "1e3",
      "two",
    ])
      expect(said("rows.count", { count })).toBeUndefined();
  });
});
