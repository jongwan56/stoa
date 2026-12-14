import type { BuildVersion } from "./generated/v3-http-api.schema";

const UNKNOWN_BUILD: BuildVersion = { version: "unknown", commit: null };
export function parseBuild(raw: unknown): BuildVersion {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return UNKNOWN_BUILD;
    }
  }
  if (typeof value !== "object" || value === null) return UNKNOWN_BUILD;
  const { version, commit, fingerprint } = value as Partial<BuildVersion>;
  if (typeof version !== "string" || !version) return UNKNOWN_BUILD;
  return {
    version,
    commit: typeof commit === "string" && commit ? commit : null,
    ...(typeof fingerprint === "string" && fingerprint ? { fingerprint } : {}),
  };
}
/**
 * The build this page was loaded as. The deployed page states it in a meta tag, outside the
 * scripts, so that a release which changes nothing in the Web serves the same scripts; the dev
 * server and tests take it from the build environment.
 */
export const WEB_BUILD: BuildVersion = parseBuild(
  (typeof document === "undefined"
    ? null
    : document.querySelector<HTMLMetaElement>('meta[name="stoa-build"]')?.content) ??
    import.meta.env.STOA_BUILD,
);
/**
 * Whether the deployed Web differs from the one this page loaded. Builds that state what they
 * serve are compared by that alone: a release that only changed the Server leaves the Web as it
 * was. Without it on either side, a different version or commit counts.
 */
export function webBuildChanged(current: BuildVersion, deployed: BuildVersion | null): boolean {
  if (!deployed || current.version === "unknown") return false;
  if (current.fingerprint && deployed.fingerprint)
    return current.fingerprint !== deployed.fingerprint;
  return (
    current.version !== deployed.version ||
    Boolean(current.commit && deployed.commit && current.commit !== deployed.commit)
  );
}
