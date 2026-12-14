import { describe, expect, it } from "vitest";
import { layoutGraph, type GitCommit } from "./git-graph";
const commit = (oid: string, parents: string[]): GitCommit => ({
  oid,
  parents,
  author: "",
  date: "",
  subject: "",
  refs: "",
});
describe("Git graph", () => {
  it("connects merge parents and preserves a side branch across intervening rows", () => {
    const graph = layoutGraph([
      commit("merge", ["main", "side"]),
      commit("main", ["base"]),
      commit("side", ["base"]),
      commit("base", []),
    ]);
    expect(graph.rows[0]?.edges).toEqual([
      { from: 0, to: 0, through: false },
      { from: 0, to: 1, through: false },
    ]);
    expect(graph.rows[1]?.edges).toContainEqual({ from: 1, to: 1, through: true });
    expect(graph.rows[2]?.edges).toContainEqual({ from: 1, to: 0, through: false });
    expect(graph.rows[3]?.incoming).toBe(true);
    expect(graph.rows[3]?.edges).toEqual([]);
  });
  it("keeps the visible prefix identical when older history is loaded", () => {
    const commits = [
      commit("a", ["b", "c"]),
      commit("b", ["d"]),
      commit("c", ["d"]),
      commit("d", []),
    ];
    expect(layoutGraph(commits).rows.slice(0, 2)).toEqual(layoutGraph(commits.slice(0, 2)).rows);
  });
  it("supports disconnected roots and octopus merges without negative lanes", () => {
    const graph = layoutGraph([
      commit("a", ["b", "c", "d"]),
      commit("b", []),
      commit("c", []),
      commit("d", []),
      commit("unrelated", []),
    ]);
    expect(
      graph.rows.flatMap((row) => row.edges).every((edge) => edge.from >= 0 && edge.to >= 0),
    ).toBe(true);
    expect(graph.rows[4]?.incoming).toBe(false);
  });
});
