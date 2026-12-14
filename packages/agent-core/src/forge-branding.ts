type SignIn = { cli: string; command: string; hostnameFlag?: string };
type Brand = {
  id: string;
  displayName: string;
  iconKind: string;
  changeRequestAbbrev: "PR" | "MR";
  changeRequestNoun: "pull request" | "merge request";
  changeRequestNumberPrefix: "#" | "!";
  issueNumberPrefix: "#";
  signIn: SignIn | null;
  cloudHosts: readonly string[];
};

const tea = { cli: "tea", command: "tea login add" };
const cloud = [
  {
    id: "github",
    label: "GitHub",
    hosts: ["github.com", "ssh.github.com"],
    login: { cli: "gh", command: "gh auth login" },
  },
  {
    id: "gitlab",
    label: "GitLab",
    hosts: ["gitlab.com"],
    login: { cli: "glab", command: "glab auth login", hostnameFlag: "--hostname" },
  },
  { id: "gitea", label: "Gitea", hosts: ["gitea.com"], login: tea },
  { id: "forgejo", label: "Forgejo", hosts: [], login: tea },
  { id: "codeberg", label: "Codeberg", hosts: ["codeberg.org"], login: tea },
] satisfies { id: string; label: string; hosts: string[]; login: SignIn }[];

function presentation(id: string, displayName: string): Brand {
  const merge = id === "gitlab";
  return {
    id,
    displayName,
    iconKind: "git",
    changeRequestAbbrev: merge ? "MR" : "PR",
    changeRequestNoun: merge ? "merge request" : "pull request",
    changeRequestNumberPrefix: merge ? "!" : "#",
    issueNumberPrefix: "#",
    signIn: null,
    cloudHosts: [],
  };
}

export const FORGE_DEFINITIONS = cloud.map(({ id, label, hosts, login }) => ({
  ...presentation(id, label),
  iconKind: id,
  cloudHosts: hosts,
  signIn: login,
}));

const brands = new Map(FORGE_DEFINITIONS.map((forge) => [forge.id, forge]));

export function getForgeDefinition(id: string): Brand | null {
  return brands.get(id) ?? null;
}

export function getForgeDefinitionOrNeutral(id: string): Brand {
  return getForgeDefinition(id) ?? presentation(id, id);
}
