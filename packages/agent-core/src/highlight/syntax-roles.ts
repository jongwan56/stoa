import { type Tag, tagHighlighter, tags } from "@lezer/highlight";
import type { HighlightStyle } from "./types.js";

const roleGroups: Record<HighlightStyle, readonly Tag[]> = {
  keyword: [tags.keyword],
  comment: [tags.comment],
  string: [tags.string, tags.attributeValue],
  number: [tags.number],
  literal: [tags.bool, tags.null, tags.atom],
  function: [tags.function(tags.variableName), tags.function(tags.propertyName)],
  definition: [
    tags.definition(tags.variableName),
    tags.definition(tags.propertyName),
    tags.definition(tags.function(tags.variableName)),
  ],
  class: [tags.className, tags.definition(tags.className)],
  type: [tags.typeName],
  tag: [tags.tagName],
  attribute: [tags.attributeName],
  property: [tags.propertyName],
  variable: [tags.variableName],
  operator: [tags.operator],
  punctuation: [tags.punctuation, tags.bracket, tags.separator],
  regexp: [tags.regexp],
  escape: [tags.escape],
  meta: [tags.meta],
  heading: [tags.heading],
  link: [tags.link, tags.url],
};

export const syntaxRoles: readonly { readonly tag: Tag; readonly role: HighlightStyle }[] =
  Object.entries(roleGroups).flatMap(([role, entries]) =>
    entries.map((tag) => ({ tag, role: role as HighlightStyle })),
  );

export const staticSyntaxHighlighter = tagHighlighter(
  syntaxRoles.map(({ tag, role }) => ({ tag, class: role })),
);
