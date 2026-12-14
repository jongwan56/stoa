import { FORGE_DEFINITIONS, getForgeDefinitionOrNeutral } from "@stoa/agent-core/forge-branding";
import {
  buildForgeBlobUrl,
  buildForgeBranchTreeUrl,
  hasForgeWebUrls,
} from "@stoa/agent-core/forge-web-links";
import { canonicalHost, parseGitRemote } from "@stoa/agent-core/git-address";
import type { ForgeAuthState } from "@stoa/agent-protocol/pane-wire";

export type Forge = string;

export function normalizeForge(id: string | null | undefined): Forge {
  return id || "github";
}

const authStates: Record<ForgeAuthState, true> = {
  authenticated: true,
  unauthenticated: true,
  cli_missing: true,
  no_remote: true,
  error: true,
};

export function parseForgeAuthState(value: unknown): ForgeAuthState | undefined {
  return typeof value === "string" && Object.hasOwn(authStates, value)
    ? (value as ForgeAuthState)
    : undefined;
}

const publicForges = new Map(
  FORGE_DEFINITIONS.flatMap(({ id, cloudHosts }) =>
    (cloudHosts ?? []).map((domain) => [canonicalHost(domain), id] as const),
  ).reverse(),
);

export function forgeFromRemoteUrl(remoteUrl: string | null | undefined): Forge | null {
  const host = remoteUrl ? parseGitRemote(remoteUrl)?.host : null;
  return host ? (publicForges.get(canonicalHost(host)) ?? null) : null;
}

export function getForgePresentation(id: Forge) {
  const brand = getForgeDefinitionOrNeutral(id);
  const forge = brand.id;
  const links = hasForgeWebUrls(forge)
    ? {
        buildBlobUrl: (file: Parameters<typeof buildForgeBlobUrl>[1]) =>
          buildForgeBlobUrl(forge, file),
        buildBranchTreeUrl: (branch: Parameters<typeof buildForgeBranchTreeUrl>[1]) =>
          buildForgeBranchTreeUrl(forge, branch),
      }
    : { buildBlobUrl: null, buildBranchTreeUrl: null };
  return {
    ...links,
    forge,
    icon: brand.iconKind,
    brandLabel: brand.displayName,
    changeRequestAbbrev: brand.changeRequestAbbrev,
    changeRequestNoun: brand.changeRequestNoun,
    numberPrefix: brand.changeRequestNumberPrefix,
    issueNumberPrefix: brand.issueNumberPrefix,
    signInCli: brand.signIn?.cli ?? null,
    changeRequestContext: brand.changeRequestAbbrev === "MR" ? ("mr" as const) : undefined,
  };
}

export type ForgePresentation = ReturnType<typeof getForgePresentation>;

export function buildForgeSignInCommand(forge: Forge, host: string | null): string | null {
  const tool = getForgeDefinitionOrNeutral(forge).signIn;
  return tool
    ? [tool.command, ...(host && tool.hostnameFlag ? [tool.hostnameFlag, host] : [])].join(" ")
    : null;
}
