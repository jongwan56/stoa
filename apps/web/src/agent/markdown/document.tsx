import { taskCopyMarks } from "@stoa/agent-core/assistant-selection-copy/markup";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import type { WebLinkTarget } from "@stoa/agent-core/external-link";
import { text } from "@stoa/agent-core/i18n/text";
import { type ASTNode, type NodeType, streamingMarkdown } from "@stoa/agent-core/markdown-parser";
import type { LinkOrigin } from "@stoa/agent-core/markdown-source";
import { type Accessor, type Child, computed, effect, For, Show, untrack } from "@stoa/view";
import { jsx } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { Hint } from "@/ui/hint";
import { Check } from "@/ui/icons";
import { LinkContextMenu } from "../../components/link-menu";
import { dataAttributes } from "../code/data-set";
import { HighlightedCodeBlock } from "../code/highlighted-code-block";
import { Tooltip } from "../overlays/tooltip";
import { MermaidFence } from "./mermaid";
import {
  extractNodeText,
  filenameFromUrl,
  keepUnchanged,
  type LinkRecognition,
  markInlineImages,
  recognizeTextLinks,
} from "./tree";

/** the Host's parser settings: soft line breaks are hard ones and quotes may be GitHub alerts. */
const PARSE_OPTIONS = { hardSoftBreaks: true, admonitions: true };

export interface LinkPressEvent {
  url: string;
  sourceType: LinkOrigin;
}

/** How a link draws and what its context menu offers. */
export interface LinkView {
  /** Stoa handles device links and document fragments without native browser navigation. */
  controlled?: boolean;
  blocked?: boolean;
  /** A blocked or unresolved address draws as text. */
  inert: boolean;
  /** Draws the context menu's choices, or null to leave the page its own menu. */
  menu: (() => Child) | null;
}

/** What the document asks of the place that shows it about its links. */
export interface DocumentLinks {
  /** Follows a link, opening a web address at `target` when the person chose where. */
  press(event: LinkPressEvent, target?: WebLinkTarget): void;
  /** How a link draws and what its context menu offers, read reactively. */
  view(url: string, origin: LinkOrigin): LinkView;
  /** The path a link leads to as a file, read reactively, and what pointing at it starts. */
  file(url: string, origin: LinkOrigin): { path: Accessor<string | null>; hover(): void };
}

export interface MarkdownDocumentProps {
  markdown: Accessor<string>;
  linkRecognition: Accessor<LinkRecognition>;
  /** Prose in the muted ink of the Host's muted compact surfaces. */
  muted: Accessor<boolean>;
  selectable: Accessor<boolean>;
  streaming: Accessor<boolean>;
  links: DocumentLinks;
  visualization?(path: Accessor<string>): Child;
  onImagePress(event: { url: string; altText: string }): void;
}

/** What every node of a document reads. */
interface Doc {
  /** The ink of prose. */
  ink: Accessor<string>;
  /** The space below a block that is followed by another. */
  gap: Accessor<string>;
  streaming: Accessor<boolean>;
  links: DocumentLinks;
  visualization: MarkdownDocumentProps["visualization"];
  onImagePress: MarkdownDocumentProps["onImagePress"];
}

/** A node at its place: the type of its parent, its place among its siblings and its gap. */
interface NodeProps {
  doc: Doc;
  node: Accessor<ASTNode>;
  parent: NodeType;
  index: number;
  /** The space below it: none for the document's last block, everything in it, and the last
   * block of a quote. */
  gap: Accessor<string>;
}

const NO_GAP = "mb-0";

/** The gaps of the blocks inside a node whose own gap is `own`. */
function innerGaps(doc: Doc, own: Accessor<string>, quote = false) {
  return (index: number, count: number) =>
    own() === NO_GAP || (quote && index === count - 1) ? NO_GAP : doc.gap();
}

const recognitionText = (recognition: LinkRecognition) =>
  `${recognition.text ?? ""}\n${recognition.inlineCode ?? ""}`;

/**
 * An answer's Markdown, drawn as the Host's renderer drew it: Stoa's parser's tree with the
 * Host's link recognition and inline images. Blocks stand a gap apart (12px on compact screens,
 * 16px otherwise) and nothing follows the last; prose takes Stoa's body role, headings its
 * heading, draft, title and body roles in semibold (the sixth muted), code the code face. Lists keep
 * the browser's markers with their items' text selectable but not the markers, task items carry a
 * disabled checkbox, notes and warnings their GitHub title and icon in their tint, tables their
 * header fill, alternating rows and column alignment, and fenced code is highlighted with a copy
 * action, or drawn as a diagram for Mermaid. Text selects in Stoa's selection color unless
 * `selectable` is off. Markdown the parser cannot read shows as its source.
 *
 * As an answer streams in, completed blocks are reused where possible and the blocks that read
 * the same keep their elements, so only what changed is drawn again and a selection elsewhere in
 * the answer stays.
 */
export function MarkdownDocument(props: MarkdownDocumentProps): Child {
  const recognition = computed(props.linkRecognition, {
    equals: (before, after) => recognitionText(before) === recognitionText(after),
  });
  const parser = computed(() => {
    const links = recognition();
    return streamingMarkdown(
      { ...PARSE_OPTIONS, inlineVisualizations: !!props.visualization },
      (tree) => {
        markInlineImages(tree);
        return recognizeTextLinks(tree, links);
      },
    );
  });
  let previous: ASTNode | null = null;
  const tree = computed(() => {
    let parsed: ASTNode | null;
    try {
      parsed = keepUnchanged(previous, parser()(props.markdown(), props.streaming()));
    } catch {
      parsed = null;
    }
    previous = parsed;
    return parsed;
  });
  const doc: Doc = {
    ink: () => (props.muted() ? "text-muted-foreground" : "text-foreground"),
    gap: () => (isNarrowWindow() ? "mb-3" : "mb-4"),
    streaming: props.streaming,
    links: props.links,
    visualization: props.visualization,
    onImagePress: props.onImagePress,
  };
  return (
    <div
      class={() =>
        cn(
          "flex flex-col selection:bg-(--selection)",
          props.selectable() ? "select-text" : "select-none",
        )
      }
    >
      <Show
        when={() => tree() !== null}
        fallback={<pre class="m-0 whitespace-pre-wrap">{props.markdown}</pre>}
      >
        <Blocks
          doc={doc}
          nodes={() => tree()?.children}
          parent="Document"
          gaps={(index, count) => (index === count - 1 ? NO_GAP : doc.gap())}
        />
      </Show>
    </div>
  );
}

/** What decides a node's elements; a node whose shape changes is drawn anew. */
function shapeOf(node: ASTNode): string {
  const attributes = node.attributes;
  switch (node.type) {
    case "Heading":
      return `Heading${headingLevel(node)}`;
    case "Paragraph":
      return loneImage(node) ? "Paragraph:image" : "Paragraph";
    case "Link":
      return attributes?.url ? "Link" : "Link:none";
    case "Admonition":
      return `Admonition:${admonitionType(node)}`;
    case "ListItem":
      return attributes?.isTask === "true" ? "ListItem:task" : "ListItem";
    case "CodeBlock":
      return isDiagram(node) ? "CodeBlock:mermaid" : "CodeBlock";
    default:
      return node.type;
  }
}

/** Draws `nodes` in order, each keeping its elements while its shape at its place stays. */
function Blocks(props: {
  doc: Doc;
  nodes: Accessor<readonly ASTNode[] | undefined>;
  parent: NodeType;
  gaps: (index: number, count: number) => string;
}): Child {
  return (
    <For each={props.nodes} keyBy={(node, index) => `${index}:${shapeOf(node)}`}>
      {(node, index) => {
        // The keyed row already owns the text node's position and lifetime.
        // It needs neither a second pair of DOM markers nor a block gap.
        const first = untrack(node);
        if (first.type === "Text") {
          const leaf = document.createTextNode(first.content ?? "");
          effect(() => {
            const value = node().content ?? "";
            const before = leaf.data;
            if (value === before) return;
            // Preserve ranges in the existing text while the answer grows.
            if (value.startsWith(before)) leaf.appendData(value.slice(before.length));
            else leaf.data = value;
          });
          return leaf;
        }
        return (
          <Node
            doc={props.doc}
            node={node}
            parent={props.parent}
            index={untrack(index)}
            gap={computed(() => props.gaps(untrack(index), props.nodes()?.length ?? 0))}
          />
        );
      }}
    </For>
  );
}

/** The children of the node in `props`, with their gaps. */
function Inner(props: NodeProps & { quote?: boolean }): Child {
  return (
    <Blocks
      doc={props.doc}
      nodes={() => props.node().children}
      parent={untrack(props.node).type}
      gaps={innerGaps(props.doc, props.gap, props.quote)}
    />
  );
}

function Node(props: NodeProps): Child {
  const { doc, node, gap } = props;
  const first = untrack(node);
  switch (first.type) {
    case "LineBreak":
      return <br />;
    case "SoftBreak":
      return " ";
    case "Paragraph":
      if (loneImage(first))
        return (
          <Picture
            {...props}
            node={() => node().children?.[0] ?? first}
            parent="Paragraph"
            index={0}
          />
        );
      if (props.parent === "ListItem")
        return (
          <span>
            <Inner {...props} />
          </span>
        );
      return (
        <p class={() => cn("text-ui", doc.ink(), gap())}>
          <Inner {...props} />
        </p>
      );
    case "Heading":
      return <Heading {...props} />;
    case "Strong":
      return (
        <strong class="font-semibold">
          <Inner {...props} />
        </strong>
      );
    case "Emphasis":
      return (
        <em class="italic">
          <Inner {...props} />
        </em>
      );
    case "Strikethrough":
      return (
        <s class="line-through decoration-muted-foreground">
          <Inner {...props} />
        </s>
      );
    case "Code":
      return (
        <code
          data-pmono=""
          class={cn(
            "rounded-sm border border-transparent bg-interactive-selected px-1 py-px font-(family-name:--font-code) text-code",
            props.parent === "Link" ? "text-inherit" : "text-foreground",
          )}
          style={ISOLATED_LTR}
        >
          <Show when={() => node().content !== undefined} fallback={<Inner {...props} />}>
            {() => node().content}
          </Show>
        </code>
      );
    case "Link":
      return first.attributes?.url ? <Link {...props} /> : <Inner {...props} />;
    case "Image":
      return <Picture {...props} />;
    case "Visualization":
      return <div class={gap}>{doc.visualization?.(() => node().content ?? "")}</div>;
    case "Blockquote":
      return (
        <blockquote
          class={() =>
            cn(
              "mx-0 border-s-3 border-interactive-selected bg-field py-3 ps-6 pe-3 text-ui text-foreground/80",
              gap(),
            )
          }
        >
          <Inner {...props} quote />
        </blockquote>
      );
    case "Admonition":
      return <Admonition {...props} />;
    case "UnorderedList":
    case "OrderedList":
      return <List {...props} />;
    case "ListItem":
      return <ListItem {...props} />;
    case "CodeBlock":
      return (
        <div class={gap}>
          {isDiagram(first) ? (
            <MermaidFence
              code={() => extractNodeText(node())}
              phase={() => (doc.streaming() ? "streaming" : "complete")}
            />
          ) : (
            <HighlightedCodeBlock
              code={() => extractNodeText(node())}
              language={() => node().attributes?.language ?? ""}
              streaming={doc.streaming}
            />
          )}
        </div>
      );
    case "ThematicBreak":
      return <hr class={() => cn("w-full border-0 border-t border-border", gap())} />;
    case "Table":
      return (
        <div class={() => cn("overflow-x-auto overflow-y-hidden rounded-sm", gap())}>
          <table class={() => cn("w-full border-collapse border border-border text-ui", doc.ink())}>
            <Inner {...props} />
          </table>
        </div>
      );
    case "TableHead":
      return (
        <thead>
          <Inner {...props} />
        </thead>
      );
    case "TableBody":
      return (
        <tbody>
          <For each={() => node().children} keyBy={(_, index) => index}>
            {(row, index) => (
              <tr class={untrack(index) % 2 === 0 ? "bg-surface" : "bg-field"}>
                <Inner {...props} node={row} />
              </tr>
            )}
          </For>
        </tbody>
      );
    case "TableRow":
      return (
        <tr>
          <Inner {...props} />
        </tr>
      );
    case "TableHeaderCell":
      return (
        <th
          class="border border-border bg-interactive-selected px-3 py-2 font-semibold text-foreground"
          style={() => cellAlignment(node())}
        >
          <Inner {...props} />
        </th>
      );
    case "TableCell":
      return (
        <td class="border border-border px-3 py-2" style={() => cellAlignment(node())}>
          <Inner {...props} />
        </td>
      );
    default:
      return null;
  }
}

/** Code reads left to right whatever the text around it does. */
const ISOLATED_LTR = { direction: "ltr", "unicode-bidi": "embed" };

/** A column's alignment, as an inline style the selection copy reads back. */
function cellAlignment(node: ASTNode) {
  const align = node.attributes?.align;
  return { "text-align": align === "center" || align === "right" ? align : "left" };
}

const loneImage = (node: ASTNode) =>
  node.children?.length === 1 && node.children[0]?.type === "Image";

const isDiagram = (node: ASTNode) => node.attributes?.language?.toLowerCase() === "mermaid";

function headingLevel(node: ASTNode): 1 | 2 | 3 | 4 | 5 | 6 {
  const level = Number.parseInt(node.attributes?.level ?? "1", 10) || 1;
  return Math.max(1, Math.min(6, level)) as 1 | 2 | 3 | 4 | 5 | 6;
}

/** Each heading level's element and Stoa type role. */
const HEADINGS = {
  1: ["h1", "text-heading"],
  2: ["h2", "text-heading"],
  3: ["h3", "text-draft"],
  4: ["h4", "text-title"],
  5: ["h5", "text-ui"],
  6: ["h6", "text-ui"],
} as const;

function Heading(props: NodeProps): Child {
  const level = headingLevel(untrack(props.node));
  const [tag, role] = HEADINGS[level];
  return jsx(tag, {
    class: () =>
      cn(
        role,
        "font-semibold",
        level === 6 ? "text-muted-foreground" : props.doc.ink(),
        props.gap(),
      ),
    children: <Inner {...props} />,
  });
}

/**
 * A link: an authored one, or one link recognition found in text or inline code. A press goes to
 * the answer's link handling instead of the browser, pointing at a link that resolves to a file
 * shows the path in a tooltip above it after 400ms, and its context menu offers what the place
 * showing the document gives it. A link that leads nowhere Stoa opens draws as text in the prose's
 * ink with a muted dotted underline, which says an address is there without looking pressable; its
 * tooltip names the address.
 */
function Link(props: NodeProps): Child {
  const { node, doc } = props;
  const url = () => node().attributes?.url ?? "";
  const origin = (): LinkOrigin => {
    if (node().attributes?.recognizedLink !== "true") return "markdown";
    return node().children?.some((child) => child.type === "Code") ? "inline-code" : "text";
  };
  const file = computed(() => doc.links.file(url(), origin()));
  const view = computed(() => doc.links.view(url(), origin()));
  const inert = () => view().inert;
  const press = (target?: WebLinkTarget) =>
    doc.links.press({ url: untrack(url), sourceType: untrack(origin) }, target);
  return (
    <Tooltip
      content={() => {
        const title = node().attributes?.title;
        const visible = !inert() && !view().controlled && extractNodeText(node()) === url();
        const path = file().path() ?? (visible ? null : url());
        return [
          title === path ? null : title,
          path,
          view().blocked && text("message.fileLinks.blocked"),
        ]
          .filter(Boolean)
          .join(" · ");
      }}
      delay={400}
      side="top"
      align="start"
      maxWidth={520}
      onHoverIn={() => untrack(file).hover()}
    >
      {(tooltip) => (
        <LinkContextMenu items={() => view().menu}>
          {(menu) => (
            <a
              ref={(element: HTMLAnchorElement) => {
                tooltip.ref(element);
                menu.ref(element);
              }}
              data-app-context-menu={menu["data-app-context-menu"]}
              href={() => (inert() || view().controlled ? undefined : url())}
              role={() => (view().controlled ? "link" : undefined)}
              tabIndex={() => (view().controlled ? 0 : undefined)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && untrack(view).controlled) {
                  event.preventDefault();
                  press();
                }
              }}
              target="_blank"
              rel="noopener noreferrer"
              class={() =>
                inert()
                  ? "wrap-anywhere underline decoration-dotted decoration-muted-foreground underline-offset-3"
                  : "text-link no-underline wrap-anywhere hover:underline"
              }
              onClick={(event) => {
                event.preventDefault();
                if (!untrack(inert)) press();
              }}
            >
              <Inner {...props} />
            </a>
          )}
        </LinkContextMenu>
      )}
    </Tooltip>
  );
}

/**
 * An image: on a line of its own, 320px tall at most and contained in the column's width; beside
 * other content, as tall as a line of text. A press or Enter or Space opens it larger, except inside
 * a link or a table cell.
 */
function Picture(props: NodeProps): Child {
  const { node } = props;
  const url = () => node().attributes?.url;
  const title = () => node().attributes?.title;
  const written = () => extractNodeText(node()).trim();
  const alt = () =>
    written() || title() || filenameFromUrl(url() ?? "") || text("message.markdown.image");
  const sizing = () =>
    node().attributes?.isInline
      ? "inline h-lh w-auto max-w-full align-middle"
      : cn("block h-80 w-full max-w-full rounded-md object-contain", props.gap());
  const opens =
    props.parent !== "Link" && props.parent !== "TableCell" && props.parent !== "TableHeaderCell";
  const open = () => props.doc.onImagePress({ url: untrack(url) ?? "", altText: untrack(written) });
  return (
    <Show when={url}>
      <Hint text={title}>
        {(trigger) => (
          <img
            {...trigger}
            src={url}
            alt={alt}
            class={() => cn(sizing(), opens && "cursor-zoom-in")}
            role={opens ? "button" : undefined}
            tabIndex={opens ? 0 : undefined}
            aria-label={opens ? alt : undefined}
            onClick={opens ? open : undefined}
            onKeyDown={
              opens
                ? (event) => {
                    if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault();
                    open();
                  }
                : undefined
            }
          />
        )}
      </Hint>
    </Show>
  );
}

/** GitHub's alert icons from Primer's octicons (16×16): info, light bulb, report, alert, stop. */
const ALERT_ICONS = {
  note: "M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z",
  tip: "M8 1.5c-2.363 0-4 1.69-4 3.75 0 .984.424 1.625.984 2.304l.214.253c.223.264.47.556.673.848.284.411.537.896.621 1.49a.75.75 0 0 1-1.484.211c-.04-.282-.163-.547-.37-.847a8.456 8.456 0 0 0-.542-.68c-.084-.1-.173-.205-.268-.32C3.201 7.75 2.5 6.766 2.5 5.25 2.5 2.31 4.863 0 8 0s5.5 2.31 5.5 5.25c0 1.516-.701 2.5-1.328 3.259-.095.115-.184.22-.268.319-.207.245-.383.453-.541.681-.208.3-.33.565-.37.847a.751.751 0 0 1-1.485-.212c.084-.593.337-1.078.621-1.489.203-.292.45-.584.673-.848.075-.088.147-.173.213-.253.561-.679.985-1.32.985-2.304 0-2.06-1.637-3.75-4-3.75ZM5.75 12h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5ZM6 15.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1-.75-.75Z",
  important:
    "M0 1.75C0 .784.784 0 1.75 0h12.5C15.216 0 16 .784 16 1.75v9.5A1.75 1.75 0 0 1 14.25 13H8.06l-2.573 2.573A1.458 1.458 0 0 1 3 14.543V13H1.75A1.75 1.75 0 0 1 0 11.25Zm1.75-.25a.25.25 0 0 0-.25.25v9.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h6.5a.25.25 0 0 0 .25-.25v-9.5a.25.25 0 0 0-.25-.25Zm7 2.25v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
  warning:
    "M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
  caution:
    "M4.47.22A.749.749 0 0 1 5 0h6c.199 0 .389.079.53.22l4.25 4.25c.141.14.22.331.22.53v6a.749.749 0 0 1-.22.53l-4.25 4.25A.749.749 0 0 1 11 16H5a.749.749 0 0 1-.53-.22L.22 11.53A.749.749 0 0 1 0 11V5c0-.199.079-.389.22-.53Zm.84 1.28L1.5 5.31v5.38l3.81 3.81h5.38l3.81-3.81V5.31L10.69 1.5ZM8 4a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 8 4Zm0 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z",
} as const;
type AlertType = keyof typeof ALERT_ICONS;

const ALERT_TINTS: Record<AlertType, string> = {
  note: "var(--focus)",
  tip: "var(--success)",
  important: "var(--status-merged)",
  warning: "var(--warning)",
  caution: "var(--danger)",
};

function admonitionType(node: ASTNode): AlertType {
  const declared = node.attributes?.admonitionType;
  return declared && declared in ALERT_ICONS ? (declared as AlertType) : "note";
}

/** A GitHub alert: a quote whose accent bar, icon and title take the alert's tint, on the selected
 * fill. */
function Admonition(props: NodeProps): Child {
  const type = admonitionType(untrack(props.node));
  return (
    <div
      class={() =>
        cn(
          "mx-0 border-s-3 border-(--admonition) bg-interactive-selected py-3 ps-6 pe-3 text-ui text-foreground/80",
          props.gap(),
        )
      }
      style={{ "--admonition": ALERT_TINTS[type] }}
    >
      <div class="mb-2 flex items-center gap-2 text-ui font-semibold text-(--admonition)">
        <svg width={14} height={14} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d={ALERT_ICONS[type]} />
        </svg>
        <span>{text(`message.markdown.admonitions.${type}`)}</span>
      </div>
      <Inner {...props} quote />
    </div>
  );
}

const isList = (node: ASTNode) => node.type === "UnorderedList" || node.type === "OrderedList";

/** A list with the browser's markers outside its items. A nested list sits right under its item's
 * text; a list of tasks drops its indent. */
function List(props: NodeProps): Child {
  const { node, doc } = props;
  const nested = props.parent === "ListItem";
  const look = () =>
    cn(
      "text-ui [list-style:revert]",
      doc.ink(),
      nested ? "mt-1 mb-0" : props.gap(),
      !nested && node().children?.some((item) => item.attributes?.isTask === "true")
        ? "ps-0"
        : "ps-6",
    );
  if (untrack(node).type === "OrderedList")
    return (
      <ol start={() => Number(node().attributes?.start ?? 1)} class={look}>
        <Inner {...props} />
      </ol>
    );
  return (
    <ul class={look}>
      <Inner {...props} />
    </ul>
  );
}

/**
 * A list item: its text, then its nested lists. The item itself is not selectable, so a selection
 * never paints its marker, while its content is, as a block of its own so every selected line paints
 * the same way. A task item leads with a disabled checkbox named after its words, its text muted
 * once done.
 */
function ListItem(props: NodeProps): Child {
  const { node, doc } = props;
  const task = untrack(node).attributes?.isTask === "true";
  const done = () => node().attributes?.taskChecked === "true";
  const words = () => node().children?.filter((child) => !isList(child));
  const lists = () => node().children?.filter(isList);
  const gaps = innerGaps(doc, props.gap);
  const parts = (nodes: Accessor<ASTNode[] | undefined>) => (
    <Blocks doc={doc} nodes={nodes} parent="ListItem" gaps={gaps} />
  );
  return (
    <li
      class={cn(
        "select-none [&>*]:select-text [&>span]:block",
        task && "list-none",
        props.index > 0 && "mt-1",
      )}
    >
      <span class={() => (task && done() ? "text-muted-foreground" : undefined)}>
        {task ? (
          <TaskCheckbox
            checked={done}
            label={() => text("message.markdown.task", { text: extractNodeText(node()) })}
          />
        ) : null}
        {parts(words)}
      </span>
      <Show when={() => (lists()?.length ?? 0) > 0}>{parts(lists)}</Show>
    </li>
  );
}

/** A task item's mark: a checkbox that shows whether the task is done and cannot be changed. It
 * copies as the task's `[x]` or `[ ]`. */
function TaskCheckbox(props: { checked: Accessor<boolean>; label: Accessor<string> }): Child {
  const copy = (name: string) => () => dataAttributes(taskCopyMarks(props.checked()))[name];
  return (
    // biome-ignore lint/a11y/useSemanticElements: a read-only task status in the accessibility tree.
    // biome-ignore lint/a11y/useFocusableInteractive: Task statuses are not Tab stops.
    <span
      data-stoa-markdown-tag={copy("data-stoa-markdown-tag")}
      data-stoa-markdown-checked={copy("data-stoa-markdown-checked")}
      role="checkbox"
      aria-checked={() => String(props.checked())}
      aria-disabled="true"
      aria-label={props.label}
      class={() =>
        cn(
          "me-2 inline-flex size-[13px] items-center justify-center rounded-sm border align-middle",
          props.checked()
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground bg-transparent",
        )
      }
    >
      <Show when={props.checked}>
        <Check size={10} />
      </Show>
    </span>
  );
}
