import type { InstallSessionSummary } from "./api";

export function equalInstallSessions(
  previous: InstallSessionSummary[],
  next: InstallSessionSummary[],
) {
  return (
    previous.length === next.length &&
    previous.every((current, index) => {
      const candidate = next[index];
      return (
        candidate !== undefined &&
        current.userCode === candidate.userCode &&
        current.hostname === candidate.hostname &&
        current.platform === candidate.platform &&
        current.architecture === candidate.architecture &&
        current.daemonVersion === candidate.daemonVersion &&
        current.expiresAt === candidate.expiresAt &&
        current.existingDaemonId === candidate.existingDaemonId
      );
    })
  );
}
