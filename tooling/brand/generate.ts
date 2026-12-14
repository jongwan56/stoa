/** Deterministic platform exports from the approved Stoa colonnade SVG. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const brand = "design-system/stoa/brand";
const desktop = "apps/desktop/src-tauri/icons";
const android = "apps/android/android/app/src/main/res";
const web = "apps/web/public";
const source = readFileSync(join(root, brand, "mark.svg"), "utf8");
const body = source.match(/<g[\s\S]*<\/g>/)?.[0];
const blue = source.match(/fill="([^"]+)"/)?.[1];
const translate = source.match(/translate\((-?[\d.]+) (-?[\d.]+)\)/);
const paths = [...source.matchAll(/<path\b([^>]*)\/>/g)].map((match) => {
  const attrs = match[1] ?? "";
  const d = attrs.match(/\bd="([^"]+)"/)?.[1];
  const opacity = attrs.match(/\bfill-opacity="([^"]+)"/)?.[1];
  if (!d) throw new Error("Unexpected master SVG path without d attribute");
  return { d, opacity };
});
if (!body || !paths.length || !blue || !translate) {
  throw new Error("Unexpected master SVG structure");
}

// App icons and in-app brand tiles place the white colonnade mark with subtle depth on a calm
// balanced-blue tile lit from above, with a faint sheen, crisp inner edge and soft shadow under
// the mark. Single-color platform masks (Safari pinned tab, Android notification icon) use the
// solid colonnade silhouette without a background tile so they stay light at status-bar sizes.
const tile = blue;
const tileLight = "#2d7ee6";
const tileDeep = "#0f52b8";
const ink = "#ffffff";
const defs = [
  "<defs>",
  `<linearGradient id="tile" x1="0.2" y1="0" x2="0.8" y2="1"><stop offset="0" stop-color="${tileLight}"/><stop offset="1" stop-color="${tileDeep}"/></linearGradient>`,
  '<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.16"/><stop offset="0.52" stop-color="#ffffff" stop-opacity="0"/></linearGradient>',
  '<filter id="lift" x="-25%" y="-25%" width="150%" height="150%"><feDropShadow dx="0" dy="1.2" stdDeviation="1.4" flood-color="#001d4a" flood-opacity="0.3"/></filter>',
  '<filter id="drop" x="-15%" y="-15%" width="130%" height="135%"><feDropShadow dx="0" dy="1.2" stdDeviation="1.4" flood-color="#000000" flood-opacity="0.3"/></filter>',
  "</defs>",
].join("");
const check = process.argv.includes("--check");
const temp = mkdtempSync(join(tmpdir(), "stoa-brand-"));
const outputs = new Map<string, string | Buffer>();

const mark = (scale = 1, color = blue) =>
  `<g transform="translate(50 50) scale(${scale}) translate(-50 -50)">${body.replace(`fill="${blue}"`, `fill="${color}"`)}</g>`;
const svg = (content: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 100 100"><title>Stoa</title>${content}</svg>\n`;

// The mark spans 64x62 units; each tile scales it to about 58-62% of the tile's visible size, and
// small renders enlarge it slightly for legibility.
type Shape = (fill: string) => string;
const plate: Shape = (fill) => `<rect x="4" y="4" width="92" height="92" rx="20" fill="${fill}"/>`;
const square: Shape = (fill) => `<path fill="${fill}" d="M0 0H100V100H0Z"/>`;
const squircle: Shape = (fill) =>
  `<path fill="${fill}" d="M32 10H68C84 10 90 16 90 32V68C90 84 84 90 68 90H32C16 90 10 84 10 68V32C10 16 16 10 32 10Z"/>`;
const rounded: Shape = (fill) => `<rect width="100" height="100" rx="22" fill="${fill}"/>`;
const roundedEdge =
  '<rect x="0.5" y="0.5" width="99" height="99" rx="21.5" fill="none" stroke="#ffffff" stroke-opacity="0.14" stroke-width="1"/>';
const disc: Shape = (fill) => `<circle cx="50" cy="50" r="48" fill="${fill}"/>`;

/** A lit tile with the white mark; renders of 32px and less keep the mark without its shadow. */
const icon = (shape: Shape, scale: number, { lifted = true, dropped = false, edge = "" } = {}) =>
  svg(
    defs +
      (dropped ? `<g filter="url(#drop)">${shape("url(#tile)")}</g>` : shape("url(#tile)")) +
      shape("url(#sheen)") +
      edge +
      (lifted ? `<g filter="url(#lift)">${mark(scale, ink)}</g>` : mark(scale, ink)),
  );

const solidMark = (scale = 1, color = "#000000") =>
  `<g transform="translate(50 50) scale(${scale}) translate(-50 -50)"><g transform="translate(${translate?.[1]} ${translate?.[2]})" fill="${color}"><path d="${paths.map((entry) => entry.d).join(" ")}"/></g></g>`;

const full = icon(square, 0.92);
const windows = icon(plate, 0.85);
const windowsSmall = icon(plate, 0.96, { lifted: false });
// macOS draws no shadow of its own under an app icon, so the tile casts one inside the canvas.
const macos = icon(squircle, 0.76, { dropped: true });
const inAppMark = icon(rounded, 0.94, { edge: roundedEdge });
const favicon = icon(rounded, 1.02, { lifted: false, edge: roundedEdge });
const round = icon(disc, 0.84);

function render(name: string, content: string, sizes?: number[]) {
  const input = join(temp, `${name}.svg`);
  const out = join(temp, name);
  writeFileSync(input, content);
  execFileSync(
    process.execPath,
    [
      "run",
      "--cwd",
      join(root, "apps/desktop"),
      "tauri",
      "icon",
      input,
      "--output",
      out,
      ...(sizes?.flatMap((size) => ["--png", String(size)]) ?? []),
    ],
    { stdio: "pipe" },
  );
  return out;
}

function png(dir: string, size: number) {
  return readFileSync(join(dir, `${size}x${size}.png`));
}

/** Vista+ ICO with independently rendered PNG frames; 32px first for Tauri's runtime icon. */
function ico(frames: [number, Buffer][]) {
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(([size, bytes], index) => {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(bytes.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += bytes.length;
  });
  return Buffer.concat([header, ...frames.map(([, bytes]) => bytes)]);
}

/** Tauri emits its ICNS HashMap in random order. Keep each encoded layer, sort the container. */
function canonicalIcns(bytes: Buffer) {
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < bytes.length; ) {
    const length = bytes.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > bytes.length) throw new Error("Invalid ICNS chunk");
    chunks.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  chunks.sort((a, b) => Buffer.compare(a.subarray(0, 4), b.subarray(0, 4)));
  return Buffer.concat([bytes.subarray(0, 8), ...chunks]);
}

function vector(size: number, scale: number, color: string, { solid = false } = {}) {
  const pathTags = paths
    .map(
      ({ d, opacity }) =>
        `            <path android:fillColor="${color}"${!solid && opacity ? ` android:fillAlpha="${opacity}"` : ""} android:pathData="${d}" />`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated from design-system/stoa/brand/mark.svg; bun run brand:generate -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="${size}dp" android:height="${size}dp"
    android:viewportWidth="100" android:viewportHeight="100">
    <group android:pivotX="50" android:pivotY="50" android:scaleX="${scale}" android:scaleY="${scale}">
        <group android:translateX="${translate?.[1]}" android:translateY="${translate?.[2]}">
${pathTags}
        </group>
    </group>
</vector>\n`;
}

try {
  outputs.set(`${brand}/app-icon.svg`, full);
  outputs.set(`${brand}/windows.svg`, windows);
  outputs.set(`${brand}/macos.svg`, macos);
  outputs.set("apps/web/src/assets/brand/mark.svg", inAppMark);
  outputs.set(`${web}/favicon.svg`, favicon);
  // A new URL invalidates previously cached Route favicons without cache policy changes.
  outputs.set(`${web}/stoa-favicon.svg`, favicon);
  outputs.set(`${web}/safari-pinned-tab.svg`, svg(solidMark(1.18, "#000000")));

  const icoSizes = [32, 16, 20, 24, 40, 48, 64, 96, 128, 256];
  const squareSizes = [30, 44, 50, 71, 89, 107, 142, 150, 284, 310];
  const windowsDir = render("windows", windows, [...new Set([...icoSizes, ...squareSizes, 512])]);
  const smallDir = render("windows-small", windowsSmall, [16, 20, 24, 32]);
  outputs.set(
    `${desktop}/icon.ico`,
    ico(icoSizes.map((size) => [size, png(size <= 32 ? smallDir : windowsDir, size)])),
  );
  for (const [name, size] of [
    ["32x32.png", 32],
    ["64x64.png", 64],
    ["128x128.png", 128],
    ["128x128@2x.png", 256],
    ["icon.png", 512],
  ] as const) {
    outputs.set(`${desktop}/${name}`, png(size === 32 ? smallDir : windowsDir, size));
  }
  for (const size of squareSizes) {
    outputs.set(
      `${desktop}/${size === 50 ? "StoreLogo" : `Square${size}x${size}Logo`}.png`,
      png(windowsDir, size),
    );
  }
  // Tauri owns the ICNS container and Retina layer encodings; only its macOS export is retained.
  const macDir = render("macos", macos);
  outputs.set(`${desktop}/icon.icns`, canonicalIcns(readFileSync(join(macDir, "icon.icns"))));
  const fullDir = render("full", full, [180, 192, 512, 1024]);
  outputs.set(`${brand}/app-icon.png`, png(fullDir, 1024));
  outputs.set(`${web}/apple-touch-icon.png`, png(fullDir, 180));
  outputs.set(`${web}/icon-192.png`, png(fullDir, 192));
  outputs.set(`${web}/icon-512.png`, png(fullDir, 512));
  const favDir = render("favicon", favicon, [16, 32, 48]);
  outputs.set(`${web}/favicon.ico`, ico([32, 16, 48].map((size) => [size, png(favDir, size)])));
  outputs.set(`${web}/favicon-16x16.png`, png(favDir, 16));
  outputs.set(`${web}/favicon-32x32.png`, png(favDir, 32));

  const legacyDensities = [
    ["mdpi", 48],
    ["hdpi", 72],
    ["xhdpi", 96],
    ["xxhdpi", 144],
    ["xxxhdpi", 192],
  ] as const;
  const legacySizes = legacyDensities.map(([, size]) => size);
  const legacyDir = render("android-legacy", icon(plate, 0.85), legacySizes);
  const roundDir = render("android-round", round, legacySizes);
  for (const [density, size] of legacyDensities) {
    outputs.set(`${android}/mipmap-${density}/ic_launcher.png`, png(legacyDir, size));
    outputs.set(`${android}/mipmap-${density}/ic_launcher_round.png`, png(roundDir, size));
  }
  // 0.62 makes the mark ~59% of the 72dp a launcher shows, as on the other tiles, and keeps its
  // farthest corner at 27.5dp, inside the 33dp safe radius.
  outputs.set(`${android}/drawable/ic_launcher_foreground.xml`, vector(108, 0.62, ink));
  outputs.set(`${android}/drawable/ic_stat_stoa.xml`, vector(24, 1.34, "#ffffff", { solid: true }));
  // The splash screen's icon tile takes the flat brand color; the launcher's layer is lit like the
  // other tiles, top-left lighter to bottom-right deeper.
  outputs.set(
    `${android}/values/ic_launcher_background.xml`,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${tile}</color>\n</resources>\n`,
  );
  outputs.set(
    `${android}/drawable/ic_launcher_tile.xml`,
    `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated from design-system/stoa/brand/mark.svg; bun run brand:generate -->
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <gradient
        android:type="linear"
        android:angle="300"
        android:startColor="${tileLight}"
        android:endColor="${tileDeep}" />
</shape>\n`,
  );
  const adaptive = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_tile" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>\n`;
  outputs.set(`${android}/mipmap-anydpi-v26/ic_launcher.xml`, adaptive);
  outputs.set(`${android}/mipmap-anydpi-v26/ic_launcher_round.xml`, adaptive);

  const stale: string[] = [];
  for (const [name, content] of outputs) {
    const destination = join(root, name);
    const bytes = Buffer.from(content);
    if (existsSync(destination) && readFileSync(destination).equals(bytes)) continue;
    stale.push(name);
    if (!check) {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
    }
  }
  if (check && stale.length) throw new Error(`Stale brand exports:\n${stale.join("\n")}`);
  console.log(
    `${check ? "Verified" : "Generated"} ${outputs.size} brand assets${check ? "" : ` (${stale.length} changed)`}.`,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
