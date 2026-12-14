import type { Toaster } from "@stoa/agent-core/toast";
import { getServices } from "./services";

/**
 * Downloads a workspace file of the Host `serverId`, telling its progress and failure in toasts.
 * The Host issues a token and Stoa streams the file through its own download route, since the
 * session socket cannot carry large or binary files.
 */
export function downloadHostFile(
  file: { serverId: string; workspaceRoot: string; path: string },
  toast: Toaster,
) {
  const report = {
    info: (message: string) => toast.show(message, { tone: "info" }),
    error: toast.error,
  };
  void getServices(file.serverId)
    .downloadFile(file.workspaceRoot, file.path, report)
    .catch(report.error);
}
