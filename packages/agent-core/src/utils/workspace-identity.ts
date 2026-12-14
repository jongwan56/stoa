export function normalizeWorkspaceOpaqueId(value: string | null | undefined) {
  return typeof value === "string" ? value.trim() || null : null;
}

export function normalizeWorkspacePath(value: string | null | undefined) {
  if (!normalizeWorkspaceOpaqueId(value) || typeof value !== "string") return null;
  const separators = value.replaceAll("\\", "/");
  return separators.replace(/\/+$/, "") || "/";
}
