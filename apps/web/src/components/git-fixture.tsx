import type { GitResult } from "../generated/protocol";
import { GitSurface, type queryGit } from "./git-surface";

const oid = (n: number) => n.toString(16).repeat(40);
const commits = [
  {
    id: 8,
    parents: [7, 6],
    refs: "HEAD -> main, origin/main",
    subject: "Merge branch 'feature/git-graph'",
  },
  { id: 7, parents: [5], refs: "", subject: "원격 Host 연결 상태 표시 개선" },
  { id: 6, parents: [4], refs: "feature/git-graph", subject: "Git 그래프와 커밋 상세 보기 추가" },
  { id: 5, parents: [3], refs: "", subject: "Terminal 복원 시 작업 경로 유지" },
  { id: 4, parents: [3], refs: "", subject: "저장소 브랜치 정보 조회" },
  {
    id: 3,
    parents: [2, 1],
    refs: "tag: v0.2.0",
    subject: "Merge pull request #24 from feature/agent",
  },
  { id: 2, parents: [1], refs: "", subject: "에이전트 실행 화면 개선" },
  { id: 1, parents: [], refs: "", subject: "Initial commit" },
].map((c) => ({
  oid: oid(c.id),
  parents: c.parents.map(oid),
  refs: c.refs,
  subject: c.subject,
  author: "Alex",
  date: "2026-09-06T13:00:00+09:00",
}));
const staged = [{ path: "apps/web/src/components/git-surface.tsx", status: "M" }];
const unstaged = [
  { path: "apps/web/src/components/git-surface.tsx", status: "M" },
  { path: "crates/protocol/src/git.rs", status: "M" },
  { path: "docs/git-workbench.md", status: "?" },
];
const load: typeof queryGit = async (_pane, query): Promise<GitResult> => {
  if (query.type === "workbench") {
    const paginate = new URLSearchParams(window.location.search).get("gitFixtures") === "history";
    if (paginate) await new Promise((resolve) => setTimeout(resolve, 700));
    const history = paginate
      ? Array.from({ length: Math.min(query.limit, 650) }, (_, index) => ({
          oid: (650 - index).toString(16).padStart(40, "0"),
          parents: index < 649 ? [(649 - index).toString(16).padStart(40, "0")] : [],
          refs: "",
          subject: `커밋 ${650 - index} · 스크롤로 이전 기록 확인`,
          author: "QA",
          date: "2026-09-09T09:00:00+09:00",
        }))
      : commits;
    return {
      type: "workbench",
      commits: history,
      branch: "main",
      head: paginate ? (history[0]?.oid ?? "") : oid(8),
      refs: [
        { name: "main", oid: oid(8), kind: "local", current: true },
        { name: "feature/git-graph", oid: oid(6), kind: "local", current: false },
        { name: "origin/main", oid: oid(5), kind: "remote", current: false },
        { name: "origin/feature/git-graph", oid: oid(4), kind: "remote", current: false },
        { name: "v0.2.0", oid: oid(3), kind: "tag", current: false },
      ],
      remotes: ["origin"],
      upstream: "origin/main",
      ahead: 3,
      behind: 0,
      staged,
      unstaged,
      hasMore: paginate && query.limit < 650,
    };
  }
  if (query.type === "network")
    return { type: "operation", message: `${query.action} 완료 (fixture)` };
  if (query.type === "files") return { type: "files", files: [...staged, ...unstaged.slice(1)] };
  if (query.type === "fileDiff")
    return {
      type: "diff",
      text: `diff --git a/${query.path} b/${query.path}\n--- a/${query.path}\n+++ b/${query.path}\n@@ -24,8 +24,10 @@\n export function GitSurface() {\n-  const view = "history";\n-  return <History />;\n+  const view = "${query.revision.type === "staged" ? "staged" : "workbench"}";\n+  const branches = useRepositoryBranches();\n+  return <Workbench branches={branches}>\n+    <Changes view={view} />\n+  </Workbench>;\n }\n`,
    };
  throw new Error("Unexpected fixture query");
};
export default function GitFixture() {
  return (
    <main style={{ height: "100dvh", display: "flex" }}>
      <div class="flex min-h-0 min-w-0 flex-1">
        <GitSurface paneId="fixture" path="/home/dev/src/stoa" load={load} />
      </div>
    </main>
  );
}
