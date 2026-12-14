import { expect, test } from "vitest";
import cases from "./match-cases.json";
import { createSearch, excerpt, type SearchEntry, type SearchField } from "./text-search";

const entry = (item: string, ...fields: SearchField[]): SearchEntry<string> => ({ item, fields });
const title = (text: string): SearchField => ({ role: "title", text });
const summary = (text: string): SearchField => ({ role: "summary", text });
const found = (entries: SearchEntry<string>[], query: string) =>
  createSearch(entries)(query).map((hit) => hit.item);
/** The text of each range a hit marks in one of its fields. */
const marked = (entries: SearchEntry<string>[], query: string, field = 0) => {
  const [hit] = createSearch(entries)(query);
  const text = entries.find((item) => item.item === hit?.item)?.fields[field]?.text ?? "";
  return hit?.ranges[field]?.map((range) => text.slice(range.start, range.end));
};

test("every word has to be found, in any field, and an empty query finds nothing", () => {
  const entries = [
    entry("ingress", title("ingress-nginx 취약점 대응"), summary("공용 GKE 인그레스 보안 검토")),
    entry("mail", title("메일 정리"), summary("안 읽은 메일을 읽음 처리")),
  ];
  expect(found(entries, "")).toEqual([]);
  expect(found(entries, "  ")).toEqual([]);
  expect(found(entries, "gke nginx")).toEqual(["ingress"]);
  expect(found(entries, "읽음")).toEqual(["mail"]);
  expect(found(entries, "없는 말")).toEqual([]);
});

test("entries holding at least half of the words follow those holding all of them", () => {
  const entries = [
    entry("pad", title("스위치·PC 겸용 가성비 무선 게임패드 추천")),
    entry("game", title("게임 서버 배포")),
    entry("all", title("무선 게임 컨트롤러 비교")),
    entry("none", title("메일 정리")),
  ];
  const hits = createSearch(entries)("무선 게임 컨트롤러");
  // One word remembered differently does not hide the entry the other two describe; an entry
  // holding only one of three words stays out.
  expect(hits.map((hit) => [hit.item, hit.missing])).toEqual([
    ["all", 0],
    ["pad", 1],
  ]);
  // With two words, one is half; the partial matches rank among themselves as usual.
  expect(found(entries, "게임 컨트롤러")).toEqual(["all", "game", "pad"]);
  // A lone word is either found or not.
  expect(found(entries, "컨트롤러")).toEqual(["all"]);
});

test("case, accents and width are set aside", () => {
  const entries = [entry("a", title("Café Résumé ＧＫＥ"))];
  expect(found(entries, "cafe")).toEqual(["a"]);
  expect(found(entries, "RESUME gke")).toEqual(["a"]);
});

test("a syllable still being typed finds the word it becomes", () => {
  const entries = [entry("a", title("인그레스 전환"))];
  expect(found(entries, "인글")).toEqual(["a"]);
  expect(found(entries, "인그ㄹ")).toEqual(["a"]);
  expect(found(entries, "전화")).toEqual(["a"]);
  expect(marked(entries, "인글")).toEqual(["인그레"]);
  // A match begins where a character begins: 레 is not found by its vowel alone.
  expect(found(entries, "ㅔ스")).toEqual([]);
  expect(found(entries, "그래")).toEqual([]);
});

test("initial consonants find a word, and one alone the syllables it begins", () => {
  const entries = [entry("a", title("로봇청소기 매물")), entry("b", title("메일 정리"))];
  expect(found(entries, "ㄹㅂㅊㅅㄱ")).toEqual(["a"]);
  expect(found(entries, "ㅁㅁ")).toEqual(["a"]);
  expect(found(entries, "ㅈㄹ")).toEqual(["b"]);
  expect(found(entries, "ㅁ")).toEqual(["b", "a"]);
  expect(found(entries, "ㅇ")).toEqual(["b"]);
  expect(marked(entries, "ㅊㅅㄱ")).toEqual(["청소기"]);
});

test("a Korean word is found written with other spacing, a Latin one is not", () => {
  const entries = [entry("a", title("로봇 청소기 piano tuner"))];
  expect(found(entries, "로봇청소기")).toEqual(["a"]);
  expect(marked(entries, "로봇청소기")).toEqual(["로봇 청소기"]);
  expect(found(entries, "not")).toEqual([]);
});

test("a title outranks a summary, and a word's start outranks its middle", () => {
  const entries = [
    entry("summary", title("메일"), summary("deploy 확인")),
    entry("middle", title("redeploy")),
    entry("word", title("서버 deploy")),
    entry("start", title("deploy 서버")),
  ];
  expect(found(entries, "deploy")).toEqual(["start", "word", "middle", "summary"]);
});

test("entries that score alike keep their given order", () => {
  const entries = [entry("first", title("배포 A")), entry("second", title("배포 B"))];
  expect(found(entries, "배포")).toEqual(["first", "second"]);
});

test("the evidence is the field a word was found best in, when the title lacks it", () => {
  const entries = [
    entry(
      "a",
      title("ingress 대응"),
      { role: "place", text: "공용 GKE" },
      summary("취약점을 고치고 전환을 검토"),
      { role: "detail", text: "/repo/infra" },
    ),
  ];
  const search = createSearch(entries);
  expect(search("ingress")[0]?.evidence).toBeNull();
  // The place line is always shown, so it is never the evidence.
  expect(search("gke")[0]?.evidence).toBeNull();
  expect(search("ingress 취약점")[0]?.evidence).toBe(2);
  expect(search("infra")[0]?.evidence).toBe(3);
  expect(marked(entries, "ingress 취약점 전환", 2)).toEqual(["취약점", "전환"]);
});

test("an excerpt keeps the found word in view and moves its ranges", () => {
  const text = `${"앞 문장입니다. ".repeat(20)}여기에 찾는 단어가 있습니다. ${"뒤 문장입니다. ".repeat(20)}`;
  const start = text.indexOf("찾는");
  const cut = excerpt(text, [{ start, end: start + 2 }], 60);
  expect(cut.text.startsWith("…")).toBe(true);
  expect(cut.text.endsWith("…")).toBe(true);
  expect(cut.text.length).toBeLessThanOrEqual(62);
  expect(cut.ranges.map((range) => cut.text.slice(range.start, range.end))).toEqual(["찾는"]);
  expect(excerpt("짧은 글", [{ start: 0, end: 2 }]).text).toBe("짧은 글");
});

// The Daemon searches conversations by the same rules (apps/daemon/src/agent/search.rs) and
// checks itself against these cases too.
test("a word is found as the cases shared with the Daemon say", () => {
  for (const { text, term, found: expected } of cases) {
    const hits = createSearch([entry("a", { role: "content", text })])(term);
    expect(hits.length > 0, `${term} in ${text}`).toBe(expected);
  }
});
