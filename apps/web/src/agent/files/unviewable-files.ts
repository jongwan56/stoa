/**
 * Files Stoa has no view for, known by their extension: a file Pane would only offer to download
 * them. A file whose extension is not here opens in a file Pane, which reads its content, since
 * many text files have no telling extension (`.log`, `Makefile`).
 */
const UNVIEWABLE = new Set([
  // Video and sound formats browsers cannot play natively
  ...["avi", "mkv", "wmv", "flv", "mpg", "mpeg", "aif", "aiff"],
  // Archives, disk images and installers
  ...["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "dmg", "iso", "img"],
  ...["pkg", "deb", "rpm", "apk", "aab", "ipa", "msi", "exe", "appimage"],
  // Office and design documents
  ...["doc", "docx", "xls", "xlsx", "ppt", "pptx", "key", "pages", "numbers"],
  ...["odt", "ods", "odp", "psd", "ai", "sketch", "fig"],
  // Pictures the file Pane does not draw
  ...["heic", "heif", "tif", "tiff", "bmp", "ico", "raw", "cr2", "nef", "dng"],
  // Fonts, compiled code and databases
  ...["ttf", "otf", "woff", "woff2", "so", "dylib", "dll", "o", "a", "class", "jar", "wasm"],
  ...["pyc", "bin", "sqlite", "sqlite3", "db"],
]);

/** Whether Stoa has no view for the file at `path`. */
export function unviewableFile(path: string): boolean {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && UNVIEWABLE.has(name.slice(dot + 1).toLowerCase());
}
