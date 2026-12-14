/** The mark a forge puts before a reference's number in text: `#12` or `!12`. */
export type ReferenceMark = "#" | "!";

/** How a forge lays out its web pages under a repository's address. */
export type ForgeRoutes = {
  /** Goes between the repository and a branch name to list the branch's files. */
  branchTree: string;
  /** Goes between the repository and a branch name to show one of its files. */
  branchFile: string;
  /** The fragment that highlights line `first`, or the lines from `first` to `last`. */
  lineFragment(first: number, last?: number): string;
  /** Follows a change request's address to show its checks, on forges that have such a page. */
  checksPage?: string;
  /** Goes between the repository and a reference's number, for each mark the forge links. */
  referencePage: Partial<Record<ReferenceMark, string>>;
};

/** Line fragments in the `#L3-L7` form, or `#L3-7` when `rangeEnd` is empty. */
function lineFragments(rangeEnd: "L" | "") {
  return (first: number, last?: number) =>
    last !== undefined && last > first ? `#L${first}-${rangeEnd}${last}` : `#L${first}`;
}

/** Gitea and the forges built on it (Forgejo, Codeberg) share one layout. */
const gitea: ForgeRoutes = {
  branchTree: "/src/branch/",
  branchFile: "/src/branch/",
  lineFragment: lineFragments("L"),
  referencePage: { "#": "/issues/", "!": "/pulls/" },
};

const byForge = new Map<string, ForgeRoutes>([
  [
    "github",
    {
      branchTree: "/tree/",
      branchFile: "/blob/",
      lineFragment: lineFragments("L"),
      checksPage: "/checks",
      referencePage: { "#": "/issues/" },
    },
  ],
  [
    "gitlab",
    {
      branchTree: "/-/tree/",
      branchFile: "/-/blob/",
      lineFragment: lineFragments(""),
      checksPage: "/pipelines",
      referencePage: { "#": "/-/issues/", "!": "/-/merge_requests/" },
    },
  ],
  ["gitea", gitea],
  ["forgejo", gitea],
  ["codeberg", gitea],
]);

/** The forge's web layout, or undefined for a forge Stoa cannot link into. */
export function forgeRoutes(forge: string): ForgeRoutes | undefined {
  return byForge.get(forge);
}
