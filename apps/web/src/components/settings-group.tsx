import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import { ChevronDown } from "@/ui/icons";
import { Label } from "@/ui/label";

/** A titled group of settings rows on one sheet, divided by hairlines. */
export function SettingsGroup(props: {
  id: string;
  title: MaybeAccessor<string>;
  description?: MaybeAccessor<string | undefined>;
  action?: Child;
  /** Classes for the sheet, such as clipping rows that fill it edge to edge. */
  sheetClass?: string;
  children: Child;
}): Child {
  return (
    <section class="grid min-w-0 gap-2" aria-labelledby={props.id}>
      <div class="flex flex-wrap items-center justify-between gap-2 px-1">
        <div class="grid min-w-0 gap-1">
          <h3 id={props.id} class="text-meta font-semibold text-muted-foreground">
            {() => read(props.title)}
          </h3>
          {() => {
            const description = read(props.description);
            return description ? (
              <p class="text-meta text-muted-foreground">{description}</p>
            ) : null;
          }}
        </div>
        {props.action}
      </div>
      <SettingsSheet class={props.sheetClass}>{props.children}</SettingsSheet>
    </section>
  );
}

/** The settings sheet with its row dividers, also used for lists without a section title. */
export function SettingsSheet(props: { class?: string; children: Child }): Child {
  return (
    <div
      class={cn(
        "settings-group divide-y divide-border rounded-xl bg-surface shadow-layer-pane",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

/** A full-width row for a status, list, or form that needs the whole sheet. */
export function SettingsContentRow(props: { children: Child }): Child {
  return <div class="grid min-w-0 gap-2 px-4 py-3">{props.children}</div>;
}

/** A settings row that reveals more rows inside the same sheet. */
export function SettingsDisclosure(props: { label: Child; children: Child }): Child {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={(trigger) => (
          <Button
            variant="ghost"
            class="min-h-14 w-full justify-start rounded-xl px-4 text-ui font-normal [&>svg:last-child]:ml-auto [&>svg:last-child]:text-muted-foreground [&>svg:last-child]:transition-transform [&>svg:last-child]:duration-standard [&>svg:last-child]:ease-standard aria-expanded:[&>svg:last-child]:rotate-180"
            {...trigger}
          >
            {props.label}
            <ChevronDown />
          </Button>
        )}
      />
      <CollapsibleContent class="divide-y divide-border">{props.children}</CollapsibleContent>
    </Collapsible>
  );
}

/**
 * One setting: its label and explanation on the left, its control at the end. Below 480px the
 * label reserves room for controls up to 64px. Wider controls wrap unless the row opts out so its
 * menu can open at the end.
 */
export function SettingsRow(props: {
  label: Child;
  htmlFor?: string;
  description?: Child;
  stack?: false;
  children: Child;
}): Child {
  const canStack = props.stack !== false;
  return (
    <div
      class={cn(
        "grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-content-gutter gap-y-2 px-4 py-3",
        canStack && "max-[480px]:flex max-[480px]:flex-wrap",
      )}
    >
      <div class="grid min-w-0 gap-1 max-[480px]:grow max-[480px]:basis-[calc(100%-var(--spacing-content-gutter)-var(--spacing-settings-inline-control))]">
        {props.htmlFor ? (
          <Label for={props.htmlFor} class="text-ui font-normal">
            {props.label}
          </Label>
        ) : (
          <span class="text-ui">{props.label}</span>
        )}
        {props.description ? (
          <p class="text-meta text-muted-foreground">{props.description}</p>
        ) : null}
      </div>
      <div
        class={cn(
          "flex min-w-0 max-w-full justify-end empty:hidden",
          canStack &&
            "max-[480px]:flex-none max-[480px]:justify-start max-[480px]:has-[>input[data-slot=input]]:w-full",
        )}
      >
        {props.children}
      </div>
    </div>
  );
}
