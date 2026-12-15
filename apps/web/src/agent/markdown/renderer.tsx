import { imageSourcesCopyMarks } from "@stoa/agent-core/assistant-selection-copy/markup";
import {
  type LinkScope,
  linkFile,
  linkKind,
  linkTooltipPath,
  openLink,
  type PaneLinks,
} from "@stoa/agent-core/document-links";
import { headingIndex } from "@stoa/agent-core/markdown-parser";
import { IMAGE_PLACEHOLDER, readAnswerSource } from "@stoa/agent-core/markdown-source";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { text as translate } from "@/i18n/text";
import { type CommandHints, matchCommandLink } from "../panels/agent-commands";
import { type DocumentLinks, MarkdownDocument } from "./document";
import { answerImages, type ImageContext } from "./images";
import { linkView, openFileLink } from "./link-views";
import { InlineVisualization } from "./visualization";

export type MarkdownProps = ImageContext & {
  text: string;
  /** Compact surfaces, such as notices and question cards. */
  compact?: boolean;
  /** On a compact surface, prose in the muted ink. */
  muted?: boolean;
  selectable?: boolean;
  /** The text is still arriving; a diagram keeps its last drawing meanwhile. */
  streaming?: boolean;
  /** Resolves visualization references in assistant answers from this Pane's Host. */
  inlineVisualizations?: boolean;
  /** Where the Pane's links lead. */
  links: PaneLinks;
  /** The agent's commands: a command written as a link puts it in the Composer. */
  commands?: CommandHints | null;
  unavailableImageText?: string;
  /** Shows an image larger. */
  openImage(url: string, fileName?: string | null): void;
};

/** A reader for the Host files a link context's client can read, kept per client. */
const readers = new WeakMap<object, ImageContext["client"]>();
function readerOf(client: LinkScope["client"]) {
  const readFile = client?.readFile;
  if (!client || !readFile) return undefined;
  const known = readers.get(client);
  if (known) return known;
  const reader = { readFile: readFile.bind(client) };
  readers.set(client, reader);
  return reader;
}

/**
 * Markdown as the Pane shows it in answers, plans, questions and their options and Markdown file
 * previews. The text is adapted (`readAnswerSource`) and its images loaded before it is drawn.
 * A link to one of the agent's commands puts the command in the Composer; any other link goes to
 * the Pane's link handling, which opens paths in a file Pane and the rest outside. Pressing an
 * image opens it larger.
 */
export function Markdown(props: Accessor<MarkdownProps>): Child {
  const commandNames = computed(() => props().commands?.names);
  const images = computed(
    (): ImageContext => {
      const {
        links,
        text,
        compact,
        muted,
        selectable,
        streaming,
        inlineVisualizations,
        commands,
        openImage,
        ...own
      } = props();
      const scope = links.scope();
      return {
        workspaceRoot: scope.workspaceRoot,
        serverId: scope.serverId,
        ...own,
        client: own.client ?? readerOf(scope.client),
      };
    },
    {
      equals: (before, after) =>
        before.client === after.client &&
        before.workspaceRoot === after.workspaceRoot &&
        before.serverId === after.serverId &&
        before.filePath === after.filePath,
    },
  );
  const text = computed(() => props().text);
  const source = computed(() =>
    readAnswerSource(text(), {
      workspaceRoot: images().workspaceRoot,
      commandNames: commandNames(),
    }),
  );
  const shown = answerImages(source, images, () => props().unavailableImageText);

  let root: HTMLElement;
  const links: DocumentLinks = {
    press({ url, sourceType }, target) {
      const { commands, links } = props();
      const command = commands ? matchCommandLink(url, sourceType, commands.names) : null;
      const link = { address: url, origin: sourceType };
      if (url.startsWith("#")) {
        const headings = [...root.querySelectorAll("h1,h2,h3,h4,h5,h6")];
        const index = headingIndex(
          headings.map((heading) => heading.textContent ?? ""),
          url.slice(1),
        );
        const heading = headings[index];
        if (heading) heading.scrollIntoView({ block: "start" });
        else
          links
            .scope()
            .toast?.show(translate("message.fileLinks.missingHeading"), { tone: "error" });
        return;
      }
      if (command) commands?.insert(command);
      else if (linkKind(links, link).kind === "file") openFileLink(links, link);
      else void openLink(links, link, target);
    },
    view(url, origin) {
      const { commands, links: paneLinks } = props();
      // A command link inserts its command; it has nothing else to offer.
      if (url.startsWith("#") && url.length > 1)
        return { inert: false, controlled: true, menu: null };
      if (commands && matchCommandLink(url, origin, commands.names))
        return { inert: false, menu: null };
      return linkView(paneLinks, { address: url, origin }, (target) =>
        links.press({ url, sourceType: origin }, target),
      );
    },
    file(url, origin) {
      const found = linkFile(props().links, { address: url, origin });
      return {
        path: () => {
          const target = found.target();
          return target ? linkTooltipPath(target, found.workspaceRoot) : null;
        },
        hover: found.prefetch,
      };
    },
  };

  const sources = computed(
    () => imageSourcesCopyMarks(shown.writtenAddresses()).stoaMarkdownImageSources,
  );
  return (
    <div
      ref={(element: HTMLElement) => {
        root = element;
      }}
      class="flex flex-col"
      data-stoa-markdown-image-sources={sources}
    >
      <MarkdownDocument
        markdown={shown.markdown}
        linkRecognition={() => source().recognition}
        muted={computed(() => Boolean(props().compact && props().muted))}
        selectable={computed(() => props().selectable ?? true)}
        streaming={computed(() => props().streaming ?? false)}
        links={links}
        visualization={
          untrack(props).inlineVisualizations
            ? (path) => <InlineVisualization path={path} host={images} />
            : undefined
        }
        onImagePress={({ url }) => {
          if (url !== IMAGE_PLACEHOLDER) props().openImage(url, shown.fileName(url));
        }}
      />
    </div>
  );
}
