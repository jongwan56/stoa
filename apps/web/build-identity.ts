import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function servedFiles(root: string, directory = ""): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = directory ? `${directory}/${entry.name}` : entry.name;
    return entry.isDirectory() ? servedFiles(root, relative) : [relative];
  });
}

/** Hash the actual output, including copied public files. The two identity files describe it. */
export function servedWebFingerprint(root: string): string {
  const hash = createHash("sha256");
  for (const file of servedFiles(root).sort()) {
    if (file === "index.html" || file === "build-info.json") continue;
    const bytes = readFileSync(join(root, file));
    hash.update(`${file}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex").slice(0, 32);
}
