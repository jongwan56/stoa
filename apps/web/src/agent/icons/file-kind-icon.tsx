import type { Child } from "@stoa/view";
import type { Icon } from "@/ui/icon";
import {
  Braces,
  Database,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  Music2,
  Settings2,
} from "@/ui/icons";

/** File kinds by extension: the glyph each draws and the color it takes. */
const KINDS: readonly [glyph: Icon, color: string, extensions: string][] = [
  [
    FileCode,
    "var(--link)",
    "ts tsx js jsx cjs mjs rs py go java kt cs c cc cpp h hpp rb php swift sh bash zsh css scss html vue svelte astro",
  ],
  [Braces, "var(--status-merged)", "json jsonc jsonl xml yaml yml toml ini dotenv"],
  [Database, "var(--status-merged)", "sql db sqlite sqlite3 parquet"],
  [FileSpreadsheet, "var(--status-merged)", "csv tsv xlsx"],
  [FileImage, "var(--success)", "jpg jpeg png svg webp gif heic heif avif ico bmp tiff"],
  [Music2, "var(--success)", "mp3 flac ogg opus aac m4a wav"],
  [Film, "var(--success)", "mp4 mov webm mkv avi"],
  [FileText, "var(--muted-foreground)", "md mdx rst txt pdf doc docx rtf"],
  [FileArchive, "var(--status-merged)", "zip gz tgz bz2 zst xz tar rar 7z"],
];

const byExtension = new Map<string, { glyph: Icon; color: string }>();
for (const [glyph, color, extensions] of KINDS)
  for (const extension of extensions.split(" ")) byExtension.set(extension, { glyph, color });

/** Names of build and repository settings files, which draw a settings glyph. */
const SETTINGS = /^(?:dockerfile|makefile|justfile|\.env(?:\.|$)|\.git(?:ignore|attributes)$)/i;

/**
 * What kind of file `fileName` is, as a glyph colored by kind: code in the link color, data and
 * archives in the merged color, media in `success`, documents muted. Other files draw a plain page
 * in the text color, or a settings glyph for build and repository settings.
 */
export function FileKindIcon(props: { fileName: string; size: number }): Child {
  const { fileName } = props;
  const dot = fileName.lastIndexOf(".");
  const kind = dot < 0 ? undefined : byExtension.get(fileName.slice(dot + 1).toLowerCase());
  const Glyph = kind?.glyph ?? (SETTINGS.test(fileName) ? Settings2 : File);
  return <Glyph size={props.size} color={kind?.color} />;
}
