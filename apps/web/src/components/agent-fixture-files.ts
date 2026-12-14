import { fixtureTimestamp } from "./agent-fixture-clock";
import { FIXTURE_DIAGRAM, FIXTURE_FILES, GENERATED_IMAGE_PATH } from "./agent-fixture-states";

/** One file of the fixture workspace as the Host stores it. */
interface FixtureFile {
  kind: "text" | "image" | "binary";
  mimeType: string;
  encoding: "utf-8" | "base64";
  content: string;
  size: number;
  revision: number;
  modifiedAt: string;
}

const CWD = "/fixture";
const OUTSIDE_CWD = "~/projects/handoff";
const OUTSIDE_FILES: Record<string, string> = {
  "1-plan.md": "# 핸드오프 계획\n\n외부 폴더에서 연 문서입니다.\n",
};
const MODIFIED_AT = fixtureTimestamp(-86_400);
/** `sample.md` changed last, so sorting by modification date puts it before `My Report.md`. */
const LATER_MODIFIED_AT: Record<string, string> = { "sample.md": fixtureTimestamp(-3600) };
/** A valid 0.1s 8 kHz 8-bit mono PCM WAV for browser media-preview QA. */
export function fixtureWavBytes(): Uint8Array<ArrayBuffer> {
  const samples = 800;
  const buffer = new ArrayBuffer(44 + samples);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeAscii(36, "data");
  view.setUint32(40, samples, true);
  new Uint8Array(buffer, 44).fill(0x80);
  return new Uint8Array(buffer);
}

/** Files the explorer does not list; they open a file Pane by path (`&file=`). */
const UNLISTED = "preview/";
const textSize = (content: string) => new TextEncoder().encode(content).length;

/** A Markdown file with front matter whose body links to another workspace file. */
const LINKS_MARKDOWN =
  "---\ntitle: 링크 모음\nowner: stoa\n---\n# 링크 문서\n\n[설정 파일](../src/config.ts)을 확인합니다.\n\n[계획 HTML](plan.html)\n";
const PLAN_HTML = `<!doctype html><html><head><link rel="stylesheet" href="css/plan.css"></head>
<body><h1>계획 페이지</h1><p id="preview">HTML 미리보기</p><a href="#preview">본문</a><img src="mark.png" alt="계획 그림">
<script src="../outside.js"></script><script src="plan.js" defer></script></body></html>`;

function mimeTypeOf(path: string) {
  if (path.endsWith(".md")) return "text/markdown";
  if (path.endsWith(".html")) return "text/html";
  if (path.endsWith(".csv")) return "text/csv";
  if (path.endsWith(".tsv")) return "text/tab-separated-values";
  if (path.endsWith(".log")) return "text/plain";
  return "text/typescript";
}

function text(
  path: string,
  content: string,
  size = textSize(content),
  modifiedAt = LATER_MODIFIED_AT[path] ?? MODIFIED_AT,
): FixtureFile {
  return {
    kind: "text",
    mimeType: mimeTypeOf(path),
    encoding: "utf-8",
    content,
    size,
    revision: 1,
    modifiedAt,
  };
}

/**
 * Which workspace the explorer shows (`&explorer=`): the usual one; `large`, which adds `logs/`
 * with 2,000 files; `hidden`, whose root holds only hidden entries; or `empty`, whose root holds
 * nothing it lists.
 */
type ExplorerWorkspace = "default" | "large" | "hidden" | "empty";

function explorerWorkspace(): ExplorerWorkspace {
  const value = new URLSearchParams(window.location.search).get("explorer");
  return value === "large" || value === "hidden" || value === "empty" ? value : "default";
}

/** The fixture workspace: the listed files, plus files the explorer does not list that open a
 * file Pane by path (`&file=`) for each kind of panel: an HTML page, an image, a binary, a text
 * file Source shows read-only, one too large to show, and a Markdown file with a link. */
function workspaceFiles(image: string, workspace: ExplorerWorkspace) {
  const files = new Map<string, FixtureFile>();
  if (workspace === "default" || workspace === "large")
    for (const [path, content] of Object.entries(FIXTURE_FILES))
      files.set(path, text(path, content));
  if (workspace === "large")
    for (let index = 1; index <= 2000; index += 1) {
      const path = `logs/run-${String(index).padStart(4, "0")}.log`;
      files.set(path, text(path, `run ${index}\n`));
    }
  if (workspace === "hidden") {
    files.set(".env", text(".env", "FIXTURE=1\n"));
    files.set(".github/workflows/ci.yml", text(".github/workflows/ci.yml", "name: ci\n"));
  }
  files.set("preview/links.md", text("preview/links.md", LINKS_MARKDOWN));
  files.set(
    "preview/metrics.csv",
    text("preview/metrics.csv", "이름,값,메모\n재시도,3,기본값\n타임아웃,10000,ms\n"),
  );
  files.set("preview/diagram.md", text("preview/diagram.md", FIXTURE_DIAGRAM));
  files.set("preview/plan.html", text("preview/plan.html", PLAN_HTML));
  files.set("preview/second.html", text("preview/second.html", "<h1>두 번째 HTML 문서</h1>"));
  files.set(
    "preview/chart.html",
    text(
      "preview/chart.html",
      `<h1>전환율 시각화</h1><button>값 표시</button><output></output>
      <script>
      document.querySelector("button").onclick = () => {
        const output = document.querySelector("output");
        try { parent.document.body; output.textContent = "앱에 접근함"; }
        catch { output.textContent = "35.7%"; }
      };
      </script>`,
    ),
  );
  files.set(
    "preview/css/plan.css",
    text(
      "preview/css/plan.css",
      "h1 { color: rgb(20, 100, 150); background-image: url(../mark.png); }",
    ),
  );
  files.set(
    "preview/plan.js",
    text(
      "preview/plan.js",
      `const result = document.createElement("output");
try { parent.document.body; result.textContent = "앱에 접근함"; }
catch { result.textContent = "스크립트 실행 및 격리 확인"; }
document.body.append(result);`,
    ),
  );
  files.set(
    "outside.js",
    text("outside.js", "document.body.textContent = '폴더 밖 스크립트 실행';"),
  );
  files.set("preview/growing.log", text("preview/growing.log", "start of log\n"));
  // Above the 1 MiB Source edits, so it is shown read-only.
  const lines = Array.from({ length: 70_000 }, (_, index) => `line ${index + 1} of the log`);
  files.set("preview/large.log", text("preview/large.log", `${lines.join("\n")}\n`));
  // Above what Source shows at all; the panel refuses it from its size, before reading.
  files.set("preview/huge.log", text("preview/huge.log", "", 60 * 1024 * 1024));
  files.set("preview/mark.png", {
    kind: "image",
    mimeType: "image/png",
    encoding: "base64",
    content: image,
    size: Math.floor((image.length * 3) / 4),
    revision: 1,
    modifiedAt: MODIFIED_AT,
  });
  const bytes = btoa(String.fromCharCode(...Array.from({ length: 2048 }, (_, i) => i % 256)));
  files.set("preview/data.bin", {
    kind: "binary",
    mimeType: "application/octet-stream",
    encoding: "base64",
    content: bytes,
    size: 2048,
    revision: 1,
    modifiedAt: MODIFIED_AT,
  });
  const wav = fixtureWavBytes();
  files.set("preview/tone.wav", {
    kind: "binary",
    mimeType: "audio/wav",
    encoding: "base64",
    content: "",
    size: wav.byteLength,
    revision: 1,
    modifiedAt: MODIFIED_AT,
  });
  return files;
}

/** The parent directory of a workspace path, `.` for the root's entries. */
const parentOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
const childPath = (parent: string, name: string) => (parent === "." ? name : `${parent}/${name}`);
const within = (path: string, directory: string) =>
  path === directory || path.startsWith(`${directory}/`);

/** The name checks the Host makes before it creates or renames an entry. */
function invalidName(name: string) {
  if (!name || name === "." || name === "..") return "Invalid name";
  if (name.includes("/") || name.includes("\\")) return "Name cannot contain path separators";
  return null;
}

/**
 * The fixture Host's files: the explorer's listings and entry changes, and the file Pane's reads,
 * observations and writes. It keeps the workspace's files and directories, so listings show what
 * was created, renamed, duplicated, deleted or written; it refuses a write over a version the
 * writer has not seen, and every write while `refuseWrites` is set. `changeOnDisk` and
 * `deleteOnDisk` change an observed file as another program would. `failNextListing` makes the
 * next listing fail, and while `holdListings` is set listings wait for `releaseListings`
 * (`&listing=held` starts held).
 */
export class FixtureFileStore {
  private files: Map<string, FixtureFile>;
  private outsideFiles: Map<string, FixtureFile>;
  private directories = new Set<string>();
  private subscriptions = new Map<string, { cwd: string; path: string }>();
  refuseWrites = false;
  failNextListing = false;
  holdListings = new URLSearchParams(window.location.search).get("listing") === "held";
  private held: (() => void)[] = [];

  constructor(
    image: string,
    private push: (message: object) => void,
  ) {
    this.files = workspaceFiles(image, explorerWorkspace());
    this.outsideFiles = new Map(
      Object.entries(OUTSIDE_FILES).map(([path, content]) => [path, text(path, content)]),
    );
    for (const path of this.files.keys())
      for (let parent = parentOf(path); parent !== "."; parent = parentOf(parent))
        this.directories.add(parent);
  }

  /** Whether `path` is a directory of the workspace: the root, or one holding entries. */
  isDirectory(path: string) {
    return path === "." || this.directories.has(path);
  }

  /** The entries directly inside directory `path`, as the Host lists them, or null when it is not
   * a directory. Files under `preview/` are not listed. */
  list(path: string) {
    if (!this.isDirectory(path)) return null;
    const entries: {
      name: string;
      path: string;
      kind: "file" | "directory";
      size: number;
      modifiedAt: string;
    }[] = [];
    for (const directory of this.directories)
      if (parentOf(directory) === path && !`${directory}/`.startsWith(UNLISTED))
        entries.push({
          name: directory.slice(directory.lastIndexOf("/") + 1),
          path: directory,
          kind: "directory",
          size: 0,
          modifiedAt: MODIFIED_AT,
        });
    for (const [file, stored] of this.files)
      if (parentOf(file) === path && !file.startsWith(UNLISTED) && file !== "outside.js")
        entries.push({
          name: file.slice(file.lastIndexOf("/") + 1),
          path: file,
          kind: "file",
          size: stored.size,
          modifiedAt: stored.modifiedAt,
        });
    return entries.sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1,
    );
  }

  /** Answers a listing now, or once listings are released while they are held. */
  whenListed(reply: () => void) {
    if (this.holdListings) this.held.push(reply);
    else reply();
  }

  /** Stops holding listings and sends the held ones. */
  releaseListings() {
    this.holdListings = false;
    for (const reply of this.held.splice(0)) reply();
  }

  private outsideTarget(cwd: string | undefined, requested: string | undefined): string | null {
    const raw = requested ?? ".";
    if (cwd === OUTSIDE_CWD)
      return raw === OUTSIDE_CWD ? "." : raw.replace(/^~\/projects\/handoff\/?/, "") || ".";
    if (raw === OUTSIDE_CWD || raw.startsWith(`${OUTSIDE_CWD}/`))
      return raw.slice(OUTSIDE_CWD.length).replace(/^\/+/, "") || ".";
    return null;
  }

  /** Answers a `file_explorer_request`. */
  explore(request: { requestId: string; cwd?: string; path: string; mode: string }) {
    const generated = request.cwd === "/" && request.path === GENERATED_IMAGE_PATH;
    const outsidePath = generated ? request.path : this.outsideTarget(request.cwd, request.path);
    if (outsidePath !== null) {
      const stored = generated
        ? this.files.get("preview/mark.png")
        : this.outsideFiles.get(outsidePath);
      const file = stored ? this.describe(outsidePath, stored) : null;
      const entries =
        !file && outsidePath === "."
          ? [...this.outsideFiles.entries()].map(([name, entry]) => ({
              name,
              path: name,
              kind: "file" as const,
              size: entry.size,
              modifiedAt: entry.modifiedAt,
            }))
          : null;
      let error: string | null = null;
      if (request.mode === "list" && file) error = "ENOTDIR: not a directory";
      else if (!file && !entries) error = "ENOENT: no such file or directory";
      return {
        type: "file_explorer_response",
        payload: {
          requestId: request.requestId,
          cwd: request.cwd ?? OUTSIDE_CWD,
          path: request.path,
          mode: request.mode,
          error,
          directory:
            request.mode === "list" && entries && !error ? { path: outsidePath, entries } : null,
          file: request.mode === "file" ? file : null,
        },
      };
    }
    const directory = request.cwd?.startsWith("/fixture/")
      ? request.cwd.slice("/fixture/".length)
      : "";
    const path =
      (request.path.startsWith("/")
        ? request.path.replace(/^\/fixture\/?/, "")
        : directory + request.path) || ".";
    const file = this.read(path);
    const entries = file ? null : this.list(path);
    let error: string | null = null;
    if (request.mode === "list" && this.failNextListing) {
      this.failNextListing = false;
      error = `EACCES: permission denied, scandir '${CWD}/${path === "." ? "" : path}'`;
    } else if (request.mode === "list" && file) error = "ENOTDIR: not a directory";
    else if (!file && !entries) error = "ENOENT: no such file or directory";
    return {
      type: "file_explorer_response",
      payload: {
        requestId: request.requestId,
        cwd: CWD,
        path: request.path,
        mode: request.mode,
        error,
        directory: request.mode === "list" && entries && !error ? { path, entries } : null,
        file: request.mode === "file" ? file : null,
      },
    };
  }

  private describe(path: string, file: FixtureFile) {
    return {
      path,
      kind: file.kind,
      encoding: file.encoding,
      content: file.content,
      mimeType: file.mimeType,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: `fixture-${file.revision}`,
    };
  }

  /** The file a `file_explorer_request` in file mode reads, or null when there is none. */
  read(path: string) {
    const file = this.files.get(path);
    return file ? this.describe(path, file) : null;
  }

  private version(path: string, cwd = CWD) {
    const store = cwd === OUTSIDE_CWD ? this.outsideFiles : this.files;
    const file = store.get(path);
    if (!file) return { status: "missing", cwd, path };
    return {
      status: "ready",
      cwd,
      path,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: `fixture-${file.revision}`,
      kind: file.kind,
      mimeType: file.mimeType,
    };
  }

  /** Answers an `fs.file.*` request, or returns null for any other request. */
  answer(request: {
    type: string;
    requestId: string;
    cwd?: string;
    subscriptionId?: string;
    path?: string;
    parentPath?: string;
    name?: string;
    kind?: "file" | "directory";
    content?: string;
    contentEncoding?: string;
    expectedRevision?: string;
  }) {
    if (request.type.startsWith("fs.entry.")) return this.changeEntry(request);
    const outsidePath = this.outsideTarget(request.cwd, request.path);
    const cwd = outsidePath !== null ? OUTSIDE_CWD : CWD;
    const path = outsidePath ?? request.path?.replace(/^\/fixture\/?/, "") ?? "";
    if (request.type === "fs.file.subscribe.request") {
      if (request.subscriptionId) this.subscriptions.set(request.subscriptionId, { cwd, path });
      return {
        type: "fs.file.subscribe.response",
        payload: {
          requestId: request.requestId,
          subscriptionId: request.subscriptionId,
          initial: this.version(path, cwd),
        },
      };
    }
    if (request.type === "fs.file.unsubscribe.request") {
      if (request.subscriptionId) this.subscriptions.delete(request.subscriptionId);
      return {
        type: "fs.file.unsubscribe.response",
        payload: { requestId: request.requestId, subscriptionId: request.subscriptionId },
      };
    }
    if (request.type === "fs.file.write.request") {
      return {
        type: "fs.file.write.response",
        payload: { requestId: request.requestId, result: this.write(path, request, cwd) },
      };
    }
    return null;
  }

  /** Answers an `fs.entry.*` request: creates, renames, duplicates or deletes an entry as the Host
   * does, with the Host's errors. */
  private changeEntry(request: {
    type: string;
    requestId: string;
    path?: string;
    parentPath?: string;
    name?: string;
    kind?: "file" | "directory";
  }) {
    const path = request.path ?? "";
    const name = request.name?.trim() ?? "";
    const reply = (kind: string, result: object) => ({
      type: `fs.entry.${kind}.response`,
      payload: { cwd: CWD, requestId: request.requestId, ...result },
    });
    const exists = (entry: string) => this.files.has(entry) || this.directories.has(entry);
    if (request.type === "fs.entry.create.request") {
      const parentPath = request.parentPath ?? ".";
      const target = childPath(parentPath, name);
      const error =
        invalidName(name) ??
        (this.isDirectory(parentPath) ? null : "Parent path is not a directory") ??
        (exists(target) ? `"${name}" already exists` : null);
      if (!error) {
        if (request.kind === "directory") this.directories.add(target);
        else this.files.set(target, text(target, "", 0, new Date().toISOString()));
      }
      return reply("create", {
        parentPath,
        path: error ? null : target,
        success: !error,
        error,
      });
    }
    if (request.type === "fs.entry.rename.request") {
      const target = childPath(parentOf(path), name);
      const error =
        invalidName(name) ??
        (exists(path) ? null : "File or folder no longer exists") ??
        (target !== path && exists(target) ? `"${name}" already exists` : null);
      if (!error) this.move(path, target, true);
      return reply("rename", { path, renamedPath: error ? null : target, success: !error, error });
    }
    if (request.type === "fs.entry.duplicate.request") {
      if (!exists(path))
        return reply("duplicate", {
          path,
          duplicatedPath: null,
          success: false,
          error: "File or folder no longer exists",
        });
      const base = path.slice(path.lastIndexOf("/") + 1);
      const dot = this.files.has(path) ? base.lastIndexOf(".") : -1;
      const [stem, extension] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
      let target = "";
      for (let copy = 1; !target || exists(target); copy += 1)
        target = childPath(
          parentOf(path),
          `${stem}${copy === 1 ? " copy" : ` copy ${copy}`}${extension}`,
        );
      this.move(path, target, false);
      return reply("duplicate", { path, duplicatedPath: target, success: true, error: null });
    }
    if (request.type === "fs.entry.delete.request") {
      const error = exists(path) ? null : "File or folder no longer exists";
      if (!error) {
        for (const file of [...this.files.keys()]) if (within(file, path)) this.files.delete(file);
        for (const directory of [...this.directories])
          if (within(directory, path)) this.directories.delete(directory);
      }
      return reply("delete", { path, success: !error, error });
    }
    return null;
  }

  /** Moves (or copies, keeping the source) an entry and everything under it to `target`. */
  private move(source: string, target: string, removeSource: boolean) {
    const moved = (entry: string) => `${target}${entry.slice(source.length)}`;
    for (const [file, stored] of [...this.files])
      if (within(file, source)) {
        if (removeSource) this.files.delete(file);
        this.files.set(moved(file), { ...stored });
      }
    for (const directory of [...this.directories])
      if (within(directory, source)) {
        if (removeSource) this.directories.delete(directory);
        this.directories.add(moved(directory));
      }
  }

  private write(path: string, request: { content?: string; expectedRevision?: string }, cwd = CWD) {
    if (this.refuseWrites) return { status: "error", error: "Host가 파일 쓰기를 거부했습니다." };
    const store = cwd === OUTSIDE_CWD ? this.outsideFiles : this.files;
    const file = store.get(path);
    if (file && request.expectedRevision && request.expectedRevision !== `fixture-${file.revision}`)
      return { status: "conflict", version: this.version(path, cwd) };
    const content = request.content ?? "";
    const next: FixtureFile = {
      ...(file ?? text(path, content)),
      content,
      size: textSize(content),
      revision: (file?.revision ?? 0) + 1,
      modifiedAt: new Date().toISOString(),
    };
    store.set(path, next);
    return {
      status: "written",
      modifiedAt: next.modifiedAt,
      revision: `fixture-${next.revision}`,
      size: next.size,
    };
  }

  /** Another program appends to each observed file, taking growing.log past the edit limit. */
  changeOnDisk() {
    for (const { cwd, path } of this.subscriptions.values()) {
      const store = cwd === OUTSIDE_CWD ? this.outsideFiles : this.files;
      const file = store.get(path);
      if (file?.kind !== "text") continue;
      const content =
        path === "preview/growing.log"
          ? file.content + "appended log line\n".repeat(70_000)
          : `${file.content}export const changedOnDisk = true;\n`;
      store.set(path, {
        ...file,
        content,
        size: textSize(content),
        revision: file.revision + 1,
        modifiedAt: new Date().toISOString(),
      });
    }
    this.announce();
  }

  /** Another program deletes every observed file. */
  deleteOnDisk() {
    for (const { cwd, path } of this.subscriptions.values())
      (cwd === OUTSIDE_CWD ? this.outsideFiles : this.files).delete(path);
    this.announce();
  }

  private announce() {
    for (const [subscriptionId, { cwd, path }] of this.subscriptions)
      this.push({
        type: "fs.file.update",
        payload: { subscriptionId, version: this.version(path, cwd) },
      });
  }
}
