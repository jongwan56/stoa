import type { HighlightToken } from "@stoa/agent-core/highlight";
import { text } from "@stoa/agent-core/i18n/text";
import { colorDiff, type DiffRow, diffTexts, readPatch } from "@stoa/agent-core/line-diff";
import { syntaxGrammar } from "@stoa/agent-core/syntax";
import { hasMeaningfulToolCallDetail } from "@stoa/agent-core/tool-disclosure";
import { extensionFromPath, tokenizeToLines } from "@stoa/agent-core/utils/highlight-cache";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, For, Show } from "@stoa/view";
import { cn } from "@/lib/utils";
import { CODE_LINE, CodeLines } from "../code/code-lines";
import { DiffView } from "../code/diff-view";

/**
 * What a tool call reported, drawn under its row, in its sheet or in a permission request: a
 * command and its output, an edit's diff, a file read (numbered from its first line) or written in
 * its syntax colors, what a search found, what a fetch read, the input and output of a call the
 * Pane has no view for (an MCP tool's, say), and the call's error.
 *
 * A call's details keep changing while it runs. Each part keeps its elements as its text grows, so
 * a reader scrolled inside the output stays where they are.
 */

/** Tool output as selectable code. */
const CODE = `${CODE_LINE} leading-[18px] select-text`;
/** A framed scroller: a hairline, 6px corners, the selected fill. */
const FRAME = "rounded-sm border border-border bg-interactive-selected";
/** Grows into the height of a sheet. */
const GROW = "flex min-h-0 flex-1 flex-col";

type Part =
  | { id: "shell"; command: string; output: string }
  | { id: "diff"; rows: DiffRow[] }
  | { id: "file"; lines: HighlightToken[][] | null; text: string; firstLine?: number }
  | { id: "nothing" }
  | { id: string; kind: "code"; text: string; framed: boolean }
  | { id: string; kind: "prose"; text: string }
  | { id: string; kind: "value"; title: string; text: string }
  | { id: string; kind: "image"; src: string }
  | { id: "error"; text: string };

type PartOf<K> = Extract<Part, K>;

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function fileLines(text: string, path: string | null | undefined) {
  const language = extensionFromPath(path);
  // Read once more when the grammar arrives; until then the lines come uncolored.
  syntaxGrammar(language ? `x.${language}` : null);
  return tokenizeToLines(text, language);
}

function partsOf(detail: ToolCallDetail | undefined): Part[] {
  switch (detail?.type) {
    case "shell":
      return [{ id: "shell", command: detail.command, output: detail.output ?? "" }];
    case "edit": {
      const rows = detail.unifiedDiff
        ? readPatch(detail.unifiedDiff)
        : diffTexts(detail.oldString ?? "", detail.newString ?? "");
      return [
        {
          id: "diff",
          rows: syntaxGrammar(detail.filePath) ? colorDiff(rows, detail.filePath) : rows,
        },
      ];
    }
    case "write":
      if (!detail.content) return [{ id: "nothing" }];
      return [
        { id: "file", text: detail.content, lines: fileLines(detail.content, detail.filePath) },
      ];
    case "read":
      if (!detail.content) return [];
      return [
        {
          id: "file",
          text: detail.content,
          lines: fileLines(detail.content, detail.filePath),
          firstLine: detail.offset ?? 1,
        },
      ];
    case "search": {
      const lists: [string, string[] | undefined][] = [
        ["found-files", detail.filePaths],
        ["web-results", detail.webResults?.map((result) => `${result.title}\n${result.url}`)],
        ["annotations", detail.annotations],
      ];
      const parts: Part[] = [];
      if (detail.content)
        parts.push({ id: "found-content", kind: "code", text: detail.content, framed: true });
      for (const [id, entries] of lists)
        if (entries?.length)
          parts.push({
            id,
            kind: "code",
            text: entries.join(id === "found-files" ? "\n" : "\n\n"),
            framed: false,
          });
      return parts;
    }
    case "fetch":
      return [
        {
          id: "fetched",
          kind: "code",
          text: detail.result ? `${detail.url}\n\n${detail.result}` : detail.url,
          framed: true,
        },
      ];
    case "plain_text":
      return detail.text ? [{ id: "text", kind: "prose", text: detail.text }] : [];
    case "unknown": {
      if (typeof detail.input === "string" && detail.output === null)
        return [{ id: "text", kind: "prose", text: detail.input }];
      const values: Part[] = [];
      for (const [id, title, value] of [
        ["input", text("toolCallDetails.input"), detail.input],
        ["output", text("toolCallDetails.output"), detail.output],
      ] as const) {
        const meaningful = hasMeaningfulToolCallDetail({
          type: "unknown",
          input: value ?? null,
          output: null,
        });
        const text = meaningful ? asText(value) : "";
        if (text) values.push({ id, kind: "value", title, text });
      }
      detail.images?.forEach(({ mimeType, data }, index) => {
        if (/^image\/[\w.+-]+$/.test(mimeType))
          values.push({
            id: `image-${index}`,
            kind: "image",
            src: `data:${mimeType};base64,${data}`,
          });
      });
      return values;
    }
    default:
      return [];
  }
}

/** Whether the detail already says the same thing in one of its displayed text parts. */
export function detailRepeatsText(detail: ToolCallDetail, description: string): boolean {
  const same = (value: string | null | undefined) => value?.trim() === description;
  // The edit's path is separate from the diff. There is no prose part to compare in a diff.
  if (detail.type === "edit") return false;
  if (detail.type === "read" || detail.type === "write") return same(detail.content);
  if (detail.type === "fetch" && (same(detail.url) || same(detail.result))) return true;
  return partsOf(detail).some((part) => {
    if ("command" in part)
      return (
        same(part.command) ||
        same(part.output) ||
        same(`${part.command.trimEnd()}\n\n${part.output.trimStart()}`)
      );
    return "text" in part && same(part.text);
  });
}

/** Keeps the parts of an unknown detail that do not repeat the already visible description. */
export function distinctUnknownDetail(
  detail: Extract<ToolCallDetail, { type: "unknown" }>,
  description: string,
): typeof detail {
  return {
    ...detail,
    input: asText(detail.input).trim() === description ? null : detail.input,
    output: asText(detail.output).trim() === description ? null : detail.output,
  };
}

/** Code that scrolls down and sideways inside a frame, or grows into a sheet's height. */
function Framed(props: { grow?: boolean; children: Child }): Child {
  return (
    <div class={cn("overflow-y-auto", FRAME, props.grow && GROW)}>
      <div class="p-3">
        <div class="overflow-x-auto">
          <div class="flex w-max flex-col">{props.children}</div>
        </div>
      </div>
    </div>
  );
}

/** A value on one line that scrolls sideways: an input or output, or the error. */
function Value(props: { text: Accessor<string>; error?: boolean }): Child {
  return (
    <div class={cn("overflow-x-auto", FRAME, props.error && "border-destructive")}>
      <div class="w-max p-3">
        <div data-pmono="" class={cn(CODE, props.error && "text-destructive")}>
          {props.text}
        </div>
      </div>
    </div>
  );
}

function Stack(props: { grow?: Accessor<boolean>; children: Child }): Child {
  return (
    <div class={() => cn("flex flex-col gap-2", props.grow?.() && GROW)}>{props.children}</div>
  );
}

function Shell(props: { part: Accessor<PartOf<{ id: "shell" }>>; grow: Accessor<boolean> }): Child {
  const output = () => props.part().output.replace(/^\n+/, "");
  return (
    <Stack grow={props.grow}>
      <div class={() => cn("overflow-hidden bg-field", props.grow() && GROW)}>
        <div class={() => cn("overflow-y-auto", props.grow() && GROW)}>
          <div class="flex grow flex-col pb-3">
            {/* As wide as the view at least, scrolling on past it by the trailing gap. */}
            <div class="@container overflow-x-auto">
              <div class="flex w-max flex-col pr-4">
                <div data-pmono="" class="min-w-[100cqw] p-3">
                  <div class={CODE}>
                    <span class="text-muted-foreground">$ </span>
                    {() => props.part().command.replace(/\n+$/, "")}
                    {() => (output() ? `\n\n${output()}` : "")}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Stack>
  );
}

function Diff(props: { part: Accessor<PartOf<{ id: "diff" }>>; grow: Accessor<boolean> }): Child {
  return (
    <Stack grow={props.grow}>
      <div class={() => cn("overflow-hidden bg-field", props.grow() && GROW)}>
        <DiffView rows={() => props.part().rows} fill={props.grow} />
      </div>
    </Stack>
  );
}

function File(props: { part: Accessor<PartOf<{ id: "file" }>>; grow: Accessor<boolean> }): Child {
  const lines = () => props.part().lines;
  return (
    <Stack grow={props.grow}>
      {() => (
        <Framed grow={props.grow()}>
          <Show
            when={() => lines() !== null}
            fallback={
              <div data-pmono="" class={CODE}>
                {() => props.part().text}
              </div>
            }
          >
            <CodeLines lines={() => lines() ?? []} firstLine={() => props.part().firstLine} />
          </Show>
        </Framed>
      )}
    </Stack>
  );
}

function Code(props: { part: Accessor<PartOf<{ kind: "code" }>> }): Child {
  const text = (
    <div data-pmono="" class={CODE}>
      {() => props.part().text}
    </div>
  );
  return <Stack>{props.part().framed ? <Framed>{text}</Framed> : text}</Stack>;
}

function Prose(props: { part: Accessor<PartOf<{ kind: "prose" }>> }): Child {
  return (
    <Stack>
      <div class={cn("overflow-y-auto", FRAME)}>
        <div class="p-3">
          <div class="select-text text-ui leading-[22px] text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
            {() => props.part().text}
          </div>
        </div>
      </div>
    </Stack>
  );
}

/** An image the call returned, inside the frame, at most the frame's width. */
function ReturnedImage(props: { part: Accessor<PartOf<{ kind: "image" }>> }): Child {
  return (
    <Stack>
      <div class={cn("p-3", FRAME)}>
        <img
          src={() => props.part().src}
          alt={text("toolCallDetails.image")}
          class="block max-h-[240px] max-w-full object-contain"
        />
      </div>
    </Stack>
  );
}

function Titled(props: { part: Accessor<PartOf<{ kind: "value" }>> }): Child {
  return (
    <>
      <div class="flex flex-row items-center gap-2 border-b border-border px-3 py-2">
        <span class="text-ui font-normal text-muted-foreground">{() => props.part().title}</span>
      </div>
      <Stack>
        <Value text={() => props.part().text} />
      </Stack>
    </>
  );
}

function Failure(props: { part: Accessor<PartOf<{ id: "error" }>> }): Child {
  return (
    <Stack>
      <span class="text-caption font-semibold tracking-[0.5px] text-destructive uppercase">
        {text("toolCallDetails.error")}
      </span>
      <Value text={() => props.part().text} error />
    </Stack>
  );
}

/** Draws one part. Its id never changes, so its kind does not either. */
function PartView(props: { part: Accessor<Part>; grow: Accessor<boolean> }): Child {
  const part = props.part as Accessor<never>;
  const first = props.part();
  if (first.id === "shell") return <Shell part={part} grow={props.grow} />;
  if (first.id === "diff") return <Diff part={part} grow={props.grow} />;
  if (first.id === "file") return <File part={part} grow={props.grow} />;
  if (first.id === "nothing") return <Stack grow={props.grow}>{null}</Stack>;
  if (first.id === "error") return <Failure part={part} />;
  if ("kind" in first && first.kind === "code") return <Code part={part} />;
  if ("kind" in first && first.kind === "prose") return <Prose part={part} />;
  if ("kind" in first && first.kind === "image") return <ReturnedImage part={part} />;
  return <Titled part={part} />;
}

export interface CallDetailsProps {
  detail: ToolCallDetail | undefined;
  /** The error the call failed with. */
  error?: string;
  /** The height past which the details scroll inside themselves; 300px unless given. */
  maxHeight?: number;
  /** Grow into the height of the sheet they fill instead of stopping at `maxHeight`. */
  fill?: boolean;
  /** Show placeholder lines, not "no details", while the call's details have not arrived. */
  loading?: boolean;
}

/**
 * A tool call's details. Together they scroll past their height allowance, so the call's row stays
 * in view above them; in a sheet, a command, edit or file grows into the sheet's height instead.
 * Without any they say so, or show placeholder lines while they load.
 */
export function CallDetails(props: Accessor<CallDetailsProps>): Child {
  // The parts are drawn again only when the call reports new details, not whenever its row is.
  const detail = computed(() => props().detail);
  const error = computed(() => props().error);
  const kind = computed(() => detail()?.type);
  const parts = computed(() => {
    const parts = partsOf(detail());
    const failure = error();
    if (failure) parts.push({ id: "error", text: failure });
    return parts;
  });
  const fill = () => props().fill ?? false;
  const grow = computed(() => {
    const type = kind();
    return fill() && (type === "shell" || type === "edit" || type === "write" || type === "read");
  });
  const allowance = () => (fill() ? undefined : (props().maxHeight ?? 300));
  const flush = () => {
    const type = kind();
    return type === "edit" || type === "shell" || type === "write";
  };
  return (
    <Show
      when={() => parts().length > 0}
      fallback={() =>
        props().loading ? (
          <div class={cn("flex flex-col gap-2 p-3", fill() && GROW)}>
            {["w-full", "w-[72%]", "w-[48%]"].map((width) => (
              <div class={`h-3 rounded-full bg-interactive-pressed ${width}`} />
            ))}
          </div>
        ) : (
          <span class="text-ui italic text-muted-foreground">{text("toolCallDetails.empty")}</span>
        )
      }
    >
      <div
        class={() =>
          cn(
            "flex flex-col",
            flush() ? "gap-2" : "gap-4",
            grow() && GROW,
            allowance() !== undefined && "overflow-y-auto",
          )
        }
        style={() => ({ maxHeight: allowance() === undefined ? undefined : `${allowance()}px` })}
      >
        <For each={parts} keyBy={(part) => part.id}>
          {(part) => <PartView part={part} grow={grow} />}
        </For>
      </div>
    </Show>
  );
}

/**
 * The copy of what an unsupported item or request carried, in the code face. It scrolls inside
 * itself past `maxHeight` (300px unless given) and sideways past its frame, and says where the copy
 * was cut short.
 */
export function RawCopy(
  props: Accessor<{ text: string; truncatedAt?: number; maxHeight?: number }>,
): Child {
  return (
    <div class="flex flex-col gap-2">
      <Show when={() => Boolean(props().text)}>
        <div
          class={cn("overflow-y-auto", FRAME)}
          style={() => ({ maxHeight: `${props().maxHeight ?? 300}px` })}
        >
          <div class="p-3">
            <div class="overflow-x-auto">
              <div class="flex w-max flex-col">
                <div data-pmono="" class={CODE}>
                  {() => props().text}
                </div>
              </div>
            </div>
          </div>
        </div>
      </Show>
      <Show when={() => props().truncatedAt !== undefined}>
        <span class="text-meta text-muted-foreground">
          {() =>
            text("agentStream.unsupported.truncated", {
              limit: (props().truncatedAt ?? 0).toLocaleString(),
            })
          }
        </span>
      </Show>
    </div>
  );
}
