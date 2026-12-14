import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { checkRepoTestMarkers, testMarkerProblemsForFile } from "./test-markers";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the repository has no forbidden skip, only, todo or bare ignore markers", () => {
  expect(checkRepoTestMarkers(root)).toEqual([]);
});

test("catches JS skip/only/todo/fixme/each/x/f markers and bare Rust ignores while allowing conditional skips and reasoned ignores", () => {
  const jsSample = [
    'test("normal", () => {});',
    'it.skipIf(!hasNative)("conditional skip allowed", () => {});',
    'test.skip("broken", () => {});',
    'describe.only("focused", () => {});',
    'it.todo("later");',
    'test.fixme("flaky", () => {});',
    'test.skip.each([1, 2])("case %i", () => {});',
    'it.skipIf(true)("always skipped", () => {});',
    'test.runIf(false)("never runs", () => {});',
    'xit("legacy skipped", () => {});',
    'fdescribe("legacy focused", () => {});',
  ].join("\n");
  expect(testMarkerProblemsForFile("apps/web/src/example.spec.ts", jsSample)).toHaveLength(9);

  const rustSample = [
    "#[test]",
    "#[ignore]",
    "fn unexplained() {}",
    "#[test] #[ignore]",
    "fn inline_unexplained() {}",
    "#[ignore] // comment without reason attribute",
    "fn commented_unexplained() {}",
    '#[cfg_attr(not(feature = "live"), ignore)]',
    "fn cfg_attr_unexplained() {}",
    "#[test]",
    '#[ignore = "requires live local provider credentials"]',
    "fn explained() {}",
    '#[cfg_attr(not(feature = "live"), ignore = "requires live feature")]',
    "fn cfg_attr_explained() {}",
  ].join("\n");
  const rustProblems = testMarkerProblemsForFile("apps/daemon/src/example.rs", rustSample);
  expect(rustProblems).toHaveLength(4);
  expect(rustProblems.map((problem) => problem.split(":")[1])).toEqual(["2", "4", "6", "8"]);
});
