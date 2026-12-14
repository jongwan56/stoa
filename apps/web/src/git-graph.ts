import type { GitResult } from "./generated/protocol";
export type GitHistory = Extract<GitResult, { type: "history" }>;
export type GitCommit = GitHistory["commits"][number];
export interface GraphRow {
  lane: number;
  incoming: boolean;
  edges: { from: number; to: number; through: boolean }[];
}

// Preserve topological order. Each lane holds the next parent it is waiting for.
export function layoutGraph(commits: GitCommit[]) {
  const lanes: string[] = [];
  let width = 1;
  const rows: GraphRow[] = [];
  for (const commit of commits) {
    const incoming = lanes.includes(commit.oid);
    if (!incoming) lanes.push(commit.oid);
    const before = [...lanes];
    const lane = lanes.indexOf(commit.oid);
    lanes.splice(lane, 1);
    commit.parents.forEach((parent, i) => {
      if (!lanes.includes(parent)) lanes.splice(i === 0 ? lane : lanes.length, 0, parent);
    });
    rows.push({
      lane,
      incoming,
      edges: [
        ...before.flatMap((oid, from) =>
          oid === commit.oid ? [] : [{ from, to: lanes.indexOf(oid), through: true }],
        ),
        ...commit.parents.map((parent) => ({
          from: lane,
          to: lanes.indexOf(parent),
          through: false,
        })),
      ],
    });
    width = Math.max(width, before.length, lanes.length);
  }
  return { rows, width: width * 18 + 22 };
}
