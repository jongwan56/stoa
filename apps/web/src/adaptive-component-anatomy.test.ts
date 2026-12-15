import { readdirSync, readFileSync } from "node:fs";
import { posix, sep } from "node:path";
import ts from "typescript-api";
import { describe, expect, test } from "vitest";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const paneCanvas = readFileSync(
  new URL("./workspace-shell/pane-canvas.tsx", import.meta.url),
  "utf8",
);
const paneLeaf = readFileSync(new URL("./workspace-shell/pane-leaf.tsx", import.meta.url), "utf8");
const sidebar = readFileSync(
  new URL("./workspace-shell/workspace-sidebar.tsx", import.meta.url),
  "utf8",
);
const tabStrip = readFileSync(
  new URL("./workspace-shell/workspace-tab-strip.tsx", import.meta.url),
  "utf8",
);
const retainedTab = readFileSync(
  new URL("./workspace-shell/retained-tabs.tsx", import.meta.url),
  "utf8",
);
// The Settings page and the group and row composition its pages share.
const settings = ["./components/settings-page.tsx", "./components/settings-group.tsx"]
  .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
  .join("\n");
const screens = readFileSync(new URL("./workspace-shell/app-screens.tsx", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
// Dialogs and alert dialogs share one primitive module.
const dialogs = readFileSync(new URL("./ui/dialog.tsx", import.meta.url), "utf8");

describe("adaptive component anatomy", () => {
  test("floats each tab-owned Pane as its own sheet on the window tone", () => {
    expect(paneLeaf).toContain(
      "terminal-pane group/pane absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--terminal)]",
    );
    // Desktop Panes are 12px sheets with a short pane shadow, one 8px gap apart; the focused Pane
    // of a split Tab takes the focus ring and a compact stage stays flush.
    expect(paneLeaf).toContain('"rounded-xl shadow-layer-pane-focus"');
    expect(paneLeaf).toContain('"rounded-xl shadow-layer-pane"');
    expect(paneLeaf).toContain("const sheetClass = () =>\n    compact()");
    expect(paneCanvas).toContain(
      "pane-canvas relative size-full min-h-0 min-w-0 flex-1 bg-transparent",
    );
    // An open on-screen keyboard folds the Tab header away, so the gap runs along the top too.
    expect(app).toContain(
      '"bg-transparent pr-2 pb-2 transition-[padding-top,padding-left] duration-layout ease-emphasized in-data-[keyboard=open]:pt-2"',
    );
    // A compact stage is one sheet under the header, through the bottom safe area.
    expect(app).toContain('"overflow-hidden bg-surface p-0 pb-[env(safe-area-inset-bottom)]"');
    expect(retainedTab).toContain("absolute inset-0");
    expect(paneLeaf).toContain("pane-content flex min-h-0 min-w-0 flex-1");
    expect(paneLeaf).toMatch(/<header\s+class="flex min-h-9 [^"]*bg-surface/);
  });

  test("keeps the desktop shell and the frames before it out of the safe areas", () => {
    // An edge-to-edge window, such as an Android tablet's, reports its system bars only through
    // env(). The compact header and Pane sheet inset themselves, so the compact shell drops this.
    const insets =
      "pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]";
    const shell = app.slice(
      app.indexOf('class="app-shell '),
      app.indexOf("data-compact={() => String(compact())}"),
    );
    expect(shell).toContain(insets);
    expect(shell).toContain("data-[compact=true]:block data-[compact=true]:p-0");
    expect(screens).toContain(insets.replace(/(^| )/g, "$1lg:"));
    expect(indexHtml).toMatch(
      /html\[data-boot="shell"\] \.boot-shell \{[^}]*padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\)\s+env\(safe-area-inset-left\);/,
    );
  });

  test("keeps the page at full width when a narrowing window leaves content wider", () => {
    // Folding a phone or rotating can leave an element (the Host's composer measurement textarea
    // under body) at the old width; without a minimum scale Android Chrome zooms the page out.
    const viewport = indexHtml.match(/<meta\s+name="viewport"\s+content="([^"]+)"/)?.[1];
    expect(viewport?.split(/,\s*/)).toEqual(
      expect.arrayContaining(["width=device-width", "initial-scale=1", "minimum-scale=1"]),
    );
  });

  test("sets capsule tabs and the rail directly on the window tone", () => {
    // The header and rail share the window tone with no hairlines; inactive tabs are text on it and
    // the active tab is a raised sheet capsule.
    expect(tabStrip).toContain(
      "workspace-header relative isolate flex h-11 min-h-11 shrink-0 items-center gap-1 bg-background pr-2",
    );
    expect(tabStrip).not.toContain("after:border-b-[0.5px]");
    // Each Tab takes clicks across a 36px row and draws its 32px capsule inside it (styles.css).
    expect(tabStrip).toMatch(/tab-item [^"]*relative isolate flex h-9 /);
    expect(tabStrip).toContain(
      'id === activeId() ? "active z-10 text-foreground" : "hover:text-foreground"',
    );
    expect(styles).toMatch(/\.tab-item::before\s*\{[^}]*inset: 2px 0;/);
    // A Tab waiting on the user takes the full ink; its state icon, not a fill, says why.
    const waiting = styles.split(".tab-item:has(> [data-waiting-on-user]) {")[1]?.split("}")[0];
    expect(waiting).toMatch(/@apply\s+[^;]*\btext-foreground\b/);
    expect(styles).not.toContain("warning-surface);\n  @apply text-foreground");
    expect(styles).toContain(
      ".tab-item.active::before {\n  background: var(--surface);\n  box-shadow: var(--elevation-tab);",
    );
    expect(app).toContain('"workspace-page relative flex min-h-0 min-w-0 flex-col bg-background"');
    expect(sidebar).toContain(
      "workspace-sidebar @container/sidebar relative flex min-w-0 flex-col overflow-hidden bg-background",
    );
    expect(sidebar).not.toContain("border-r-[0.5px]");
  });

  test("uses the shared navigation action row for the tree and Tab capsules", () => {
    const tree = readFileSync(new URL("./components/workspace-tree.tsx", import.meta.url), "utf8");
    const history = readFileSync(
      new URL("./components/navigation-history-controls.tsx", import.meta.url),
      "utf8",
    );
    for (const source of [tree, tabStrip]) {
      expect(source).toContain("navigation-action-row");
      expect(source).toContain("navigation-target");
      expect(source).toContain("navigation-content");
      expect(source).toContain("navigation-actions");
      expect(source).toContain("navigation-action-slot");
      expect(source).not.toMatch(/navigation-actions[^"]*navigation-action-slot/);
      expect(source).not.toMatch(/navigation-actions[^"]*\bpr-/);
      expect(source).not.toMatch(/navigation-content[^"]*\bpr-/);
      expect(source).not.toMatch(/content-action-(?:layout|toolbar|hit-slot)/);
    }
    expect(history).toContain("drawerHeaderActionClass");
  });

  test("bounds the compact and coarse-pointer tree menus' touch reach by the same height as their rows", () => {
    expect(styles).toMatch(
      /\[data-tree-surface="rail"\]\s*\{[^}]*--tree-row-height:\s*--spacing\(8\);/,
    );
    expect(styles).toMatch(
      /\[data-tree-surface="drawer"\]\s*\{[^}]*--tree-row-height:\s*--spacing\(11\);/,
    );
    expect(styles).toMatch(
      /\[data-tree-surface="drawer"\] \.touch-hit::after\s*\{\s*inset-block:\s*calc\(50% - var\(--tree-row-height\) \/ 2\);\s*\}/,
    );
    expect(styles).toMatch(
      /@media \(pointer: coarse\)\s*\{\s*\[data-tree-surface="rail"\]\s*\{\s*--tree-row-height:\s*--spacing\(11\);\s*\}\s*\[data-tree-surface="rail"\] \.touch-hit::after\s*\{\s*inset-block:\s*calc\(50% - var\(--tree-row-height\) \/ 2\);\s*\}\s*\}/,
    );
  });

  test("hides the local ports button with other unfocused Pane actions until hover or focus", () => {
    expect(styles).toMatch(
      /\.pane-unfocused:not\(:hover, :focus-within\)\s*\.pane-header-actions\s*>\s*:not\(\.pane-host-update-button, \.pane-jobs-button, \[aria-expanded="true"\]\)\s*\{\s*opacity: 0;/,
    );
  });

  test("keeps coarse-pointer desktop Tab close and unfocused Pane actions quiet", () => {
    expect(styles).toMatch(
      /@media \(pointer: coarse\)\s*\{\s*\.tree-item\.navigation-action-row:not\(\.tree-pane > :not\(:has\(> \[data-selected="true"\]\)\)\),\s*\.tab-item:is\(\.active,\s*:has\(:focus-visible\),\s*:has\(\.tab-close-overlay button\[aria-busy="true"\]\)\)\s*>\s*\.navigation-action-row\s*\{\s*@apply navigation-actions-inline;\s*\}\s*\}/,
    );
    expect(styles).toMatch(
      /@media \(pointer: coarse\)\s*\{\s*\.pane-unfocused:not\(:focus-within\)\s*\.pane-header-actions\s*>\s*:not\(\.pane-host-update-button,\s*\[aria-busy="true"\],\s*\[aria-expanded="true"\]\)\s*\{\s*display:\s*none;\s*\}\s*\.pane-unfocused:not\(:focus-within\) \.pane-muted-title-indicator\s*\{\s*display:\s*inline-flex;\s*\}\s*\}/,
    );
  });

  test("keeps the rail's and the drawer's actions in their headers beside history", () => {
    // The rail header leads with Hide sidebar and holds Recently closed and New Workspace as 28px
    // icon buttons before back and forward; the drawer header carries the same two beside its
    // history, so both lists start under the view switch.
    const desktop = sidebar.slice(
      sidebar.indexOf("export function WorkspaceSidebar"),
      sidebar.indexOf("export function MobileWorkspaceActions"),
    );
    const drawerActions = sidebar.slice(
      sidebar.indexOf("export function MobileWorkspaceActions"),
      sidebar.indexOf("export function MobileWorkspaceNavigation"),
    );
    const drawer = sidebar.slice(sidebar.indexOf("export function MobileWorkspaceNavigation"));
    expect(desktop).toContain('label={text("shell.sidebar.hide")}');
    expect(desktop).toContain("<ClosedItemsPopover");
    expect(desktop).toContain("label={shortcutNames.newWorkspace}");
    expect(desktop.match(/size="icon-sm"/g)).toHaveLength(2);
    expect(drawerActions).toContain('label={text("workspaces.closed.title")}');
    expect(drawerActions).toContain("label={shortcutNames.newWorkspace}");
    expect(drawer).not.toContain("새 워크스페이스");
    expect(desktop).toContain("<SidebarViews {...props.attention} />");
    expect(drawer).toContain("<SidebarViews {...props.attention} drawer />");
  });

  test("shares the new-Pane menu across the Tab button, split button and Pane menus", () => {
    const contextMenu = readFileSync(
      new URL("./components/pane-split-menu.tsx", import.meta.url),
      "utf8",
    );
    const compactPane = readFileSync(
      new URL("./components/mobile-pane-navigation.tsx", import.meta.url),
      "utf8",
    );
    expect(tabStrip).toMatch(
      /<PaneCreateContextMenu\b[^>]*>[\s\S]*?label=\{shortcutNames.newTab\}[\s\S]*?<\/PaneCreateContextMenu>/,
    );
    expect(paneLeaf.match(/<PaneCreateContextMenu\b/g)).toHaveLength(1);
    expect(paneLeaf).toContain('surface="pane-header-menu"');
    const commands = readFileSync(
      new URL("./workspace-shell/item-commands.ts", import.meta.url),
      "utf8",
    );
    expect(contextMenu).toContain("<CommandItems");
    expect(contextMenu).toContain("newPaneCommands(");
    expect(compactPane).toContain("<CommandItems commands={() => newPane().children} />");
    expect(compactPane).toContain('({ id }) => id === "new-pane"');
    expect(commands).toMatch(/"new-pane"[\s\S]*?newPaneCommands\(/);
  });

  test("puts the rail header, Tab labels and macOS traffic lights on one 22px line", () => {
    // The 44px header centers its Tabs (32px capsules in 36px rows) 22px down, the 44px rail header centers there too, and
    // the Desktop app pins the traffic lights to it (apps/desktop/src-tauri/src/traffic_lights.rs
    // CENTER_Y, outside this package's sources); a compact macOS window's first header row follows
    // as a 44px row.
    expect(tabStrip).toContain("flex h-11 min-h-11 shrink-0 items-center");
    expect(tabStrip).toMatch(/tab-item [^"]*h-9 /);
    expect(sidebar).toContain('class="sidebar-brand flex h-11 items-center gap-0 pr-2 pl-2');
    expect(styles).not.toContain("--native-macos-title-offset");
    expect(styles).toContain(
      '.app-shell[data-compact="true"] .mobile-shell-header {\n  min-height: 3rem;\n  padding-top: 0;',
    );
  });

  test("keeps dialog actions a plain right-aligned row inside the dialog padding", () => {
    // Dialog padding is 24px (16px at 480px and below); a footer band pulled out by the stock 16px
    // margins floated as an inset grey box, so footers carry no band, border or negative margin.
    expect(dialogs).not.toMatch(/-mx-4 -mb-4/);
    expect(dialogs).not.toMatch(/footer[^\n]*bg-muted/);
    expect(dialogs).toContain('"mt-2 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"');
    expect(dialogs).toContain('"mt-4 flex flex-col-reverse gap-2');
    // Both cards: the dialog's and the alert dialog's.
    expect(dialogs.match(/ p-6 [^"]*max-\[480px\]:p-4/g)).toHaveLength(2);
  });

  test("routes settings headings and sheets through the settings primitives", () => {
    const source = new URL("./", import.meta.url);
    const files = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".tsx") && !path.endsWith(".test.tsx"))
      .map((path) => path.split(sep).join("/"))
      .map((path) =>
        ts.createSourceFile(
          path,
          readFileSync(new URL(path, source), "utf8"),
          ts.ScriptTarget.Latest,
          true,
        ),
      );
    const settingsFiles = new Set<string>();
    for (const file of files) {
      const page = posix.basename(file.fileName) === "settings-page.tsx";
      const rendered = new Set<string>();
      if (page) {
        settingsFiles.add(file.fileName);
        function collect(node: ts.Node) {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            rendered.add(node.tagName.getText(file));
          }
          ts.forEachChild(node, collect);
        }
        collect(file);
      }
      for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
          continue;
        const specifier = statement.moduleSpecifier.text;
        if (specifier.endsWith("/settings-group")) settingsFiles.add(file.fileName);

        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        const names =
          bindings && ts.isNamedImports(bindings)
            ? bindings.elements.map(({ name }) => name.text)
            : [];
        if (clause?.name) names.push(clause.name.text);
        if (!names.some((name) => rendered.has(name))) continue;
        // Shared UI primitives also render dialogs and other headings outside settings sections.
        if (specifier.startsWith(".")) {
          settingsFiles.add(posix.join(posix.dirname(file.fileName), `${specifier}.tsx`));
        } else if (specifier.startsWith("@/") && !specifier.startsWith("@/ui/")) {
          settingsFiles.add(`${specifier.slice(2)}.tsx`);
        }
      }
    }
    settingsFiles.delete("components/settings-group.tsx");

    const violations: string[] = [];
    for (const file of files) {
      if (!settingsFiles.has(file.fileName)) continue;
      function report(node: ts.Node) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        violations.push(`${file.fileName}:${line + 1} ${node.getText(file)}`);
      }
      function visit(node: ts.Node, owner?: string) {
        if (ts.isFunctionDeclaration(node)) owner = node.name?.text;
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(file);
          const attributes = node.attributes.getText(file);
          const pageFrame =
            owner === "SettingsPage" &&
            tag === "section" &&
            attributes.includes('aria-label={text("settingsPage.page.title")}');
          const pageTitle =
            owner === "SettingsPage" &&
            tag === "h2" &&
            ts.isJsxElement(node.parent) &&
            node.parent.children.some(
              (child) => ts.isJsxExpression(child) && child.expression?.getText(file) === "title",
            );
          const dialogHeading =
            owner === "PaneShareDialog" &&
            tag === "h3" &&
            ts.isJsxElement(node.parent) &&
            node.parent.children.some(
              (child) =>
                ts.isJsxExpression(child) &&
                child.expression?.getText(file) === 'text("shares.list.label")',
            );
          if (/^(?:section|h[2-6])$/.test(tag) && !pageFrame && !pageTitle && !dialogHeading) {
            report(node);
          }
        }
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
          const classes = node.text.split(/\s+/);
          if (
            classes.includes("text-title") ||
            /\bshadow-layer-pane\b/.test(node.text) ||
            (classes.includes("border-t") && classes.includes("py-6"))
          )
            report(node);
        }
        ts.forEachChild(node, (child) => visit(child, owner));
      }
      visit(file);
    }
    expect(violations).toEqual([]);
  });

  test("says inline errors only through the Alert primitive", () => {
    // Hand-drawn inline errors drifted into bare red text, borders and unlike cards; every error
    // beside what failed is `ui/alert`. Only whole-surface states and toasts announce on their own.
    const surfaces = new Set([
      "App.tsx", // the close-save and mutation error toasts
      "workspace-shell/app-screens.tsx", // the connection-error entry card
      "workspace-shell/pane-state.tsx", // a Pane that failed to render
      "components/render-error-boundary.tsx", // the app that failed to render
      "agent/files/text-toolbar.tsx", // the warning strip for a file changed on disk
    ]);
    const source = new URL("./", import.meta.url);
    const offenders = readdirSync(source, { recursive: true, encoding: "utf8" })
      .map((path) => path.split(sep).join("/"))
      .filter(
        (path) =>
          path.endsWith(".tsx") &&
          !path.endsWith(".test.tsx") &&
          !path.startsWith("ui/") &&
          !surfaces.has(path) &&
          readFileSync(new URL(path, source), "utf8").includes('role="alert"'),
      );
    expect(offenders).toEqual([]);
  });

  test("groups settings into label-and-control rows that apply at once", () => {
    // Settings are a white page, and each group is one sheet lifted by the Pane ring and shadow.
    expect(settings).toContain(
      '"settings-page absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-surface animate-in fade-in-0 slide-in-from-bottom-1 duration-fast ease-emphasized"',
    );
    expect(settings).toContain(
      '"settings-group divide-y divide-border rounded-xl bg-surface shadow-layer-pane"',
    );
    expect(settings).toContain(
      '"grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-content-gutter gap-y-2 px-4 py-3"',
    );
    // The label leaves exactly one gutter and 64px for the control before the flex line wraps.
    expect(styles).toContain("--spacing-settings-inline-control: 64px");
    expect(settings).toContain(
      "max-[480px]:grow max-[480px]:basis-[calc(100%-var(--spacing-content-gutter)-var(--spacing-settings-inline-control))]",
    );
    expect(settings).toContain("max-[480px]:flex-none max-[480px]:justify-start");
    expect(settings).toContain("max-[480px]:has-[>input[data-slot=input]]:w-full");
    expect(settings).toContain('canStack && "max-[480px]:flex max-[480px]:flex-wrap"');
    // Settings save as they change; there is no form to submit or reset.
    expect(settings).not.toMatch(/type="(?:submit|reset)"|<form|<fieldset/);
  });
});
