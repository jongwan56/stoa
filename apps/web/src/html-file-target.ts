import { isAbsolutePath, isHomePath } from "@stoa/agent-core/local-file-path";

export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function isHtmlBrowserTarget(target: unknown): target is { kind: "file"; path: string } {
  if (!target || typeof target !== "object") return false;
  const file = target as { kind?: unknown; path?: unknown; view?: unknown; lineStart?: unknown };
  return (
    file.kind === "file" &&
    typeof file.path === "string" &&
    isHtmlPath(file.path) &&
    file.view !== "source" &&
    file.lineStart == null
  );
}

/** A file URL or rooted Host path explicitly submitted to the browser's address bar. */
export function htmlBrowserAddress(input: string): string | null {
  let path = input.trim();
  if (path.toLowerCase().startsWith("file:")) {
    try {
      const file = new URL(path);
      if (file.host || file.search || file.hash) return null;
      path = decodeURIComponent(file.pathname).replace(/^\/(?=[a-z]:\/)/i, "");
    } catch {
      return null;
    }
  }
  return isHtmlPath(path) && (isAbsolutePath(path) || isHomePath(path)) ? path : null;
}
