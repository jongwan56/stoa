export function stripCwdPrefix(path: string, cwd?: string): string {
  if (!cwd || !path) return path;
  const directory = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
  const absolute = path.replaceAll("\\", "/");
  if (absolute.startsWith(`${directory}/`)) return absolute.slice(directory.length + 1);
  return directory === absolute ? "." : path;
}
